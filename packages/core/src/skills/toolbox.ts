import { schema, withTenant, type Db } from '@replyo/db';
import type { ToolCall, ToolDefinition as LlmToolDefinition } from '@replyo/llm';
import {
  PLUGIN_API_VERSION,
  TOOL_NAME_PATTERN,
  type ReplyoPlugin,
  type Skill,
  type ToolContext,
} from '@replyo/plugin-api';
import { and, count, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BotSkills } from '../bots.js';
import { getSkillSettings } from './settings.js';
import { BUILT_IN_TOOLS } from './tools/index.js';
import {
  noEffects,
  type CoreTool,
  type CoreToolContext,
  type ToolChat,
  type ToolServices,
  type TurnEffects,
} from './tool.js';

const { toolCalls } = schema;

/**
 * The tools an answer may use (ARCHITECTURE §6, "Tools"): Replyo's own and the plugins'
 * (D-048), each offered only to bots whose skills switch it on (D-050). Every call goes through
 * the same gate, whoever wrote the tool:
 * - the arguments are checked against the tool's zod schema; an invalid call goes back to the
 *   AI with the reason (the answer step allows that once);
 * - customers have rate limits (order lookups: 5 an hour, EC-F03);
 * - a tool gets 5 seconds, then the AI hears it's unavailable;
 * - every call is recorded (tool, outcome, time taken) — never its arguments or result;
 * - results reach the AI as JSON, cut at 4,000 characters (EC-F11).
 */

export const TOOL_LIMITS = {
  timeoutMs: 5_000,
  maxResultChars: 4_000,
  maxDescriptionChars: 1_000,
} as const;

export type ToolOutcome = (typeof schema.TOOL_CALL_OUTCOMES)[number];

export class PluginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginError';
  }
}

export interface ToolboxOptions {
  /** Replyo's own tools; all of them (skills/tools) when missing. */
  builtIn?: readonly CoreTool[];
  plugins?: readonly ReplyoPlugin[];
  /** Per call; tests shorten it. */
  timeoutMs?: number;
  services?: ToolServices;
  logger?: { warn(obj: object, msg?: string): void };
}

/** The bot and chat one answer is for. Everything here comes from the server. */
export interface ToolTurn {
  tenantId: string;
  botId: string;
  botName: string;
  skills: BotSkills;
  chat?: ToolChat;
}

export interface ToolRun {
  outcome: ToolOutcome;
  /** The result for the AI (JSON). */
  content: string;
}

/** The tools of one answer, and what they decided. */
export interface ToolSession {
  /** Empty when the bot has no tools: the answer is then a plain answer. */
  definitions: LlmToolDefinition[];
  effects: TurnEffects;
  /** The bot's time zone (its opening hours', else the account's): the AI is told the time. */
  timezone: string;
  /**
   * Runs one call the AI asked for, stopping at its time limit or at `deadline` (epoch ms, the
   * answer step's), whichever comes first. Never throws: failures become results for the AI.
   */
  run(call: ToolCall, deadline?: number): Promise<ToolRun>;
}

export interface Toolbox {
  /** Every tool's name, for logs and tests. */
  readonly names: readonly string[];
  open(db: Db, turn: ToolTurn): Promise<ToolSession>;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)\]\\]+/gi;

/** A JSON Schema for the AI, from a zod schema. Function parameters must be an object. */
function parametersOf(tool: { name: string; input: z.ZodType }): Record<string, unknown> {
  const json = z.toJSONSchema(tool.input, { io: 'input', unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  delete json.$schema;
  if (json.type !== 'object') {
    throw new PluginError(`tool "${tool.name}": its input must be a zod object`);
  }
  return json;
}

/** A plugin's tool, run with only what plugins may see: never the database or the effects. */
function fromPlugin(tool: ReplyoPlugin['tools'][number]): CoreTool {
  return {
    name: tool.name,
    description: tool.description,
    input: tool.input,
    ...(tool.skills ? { skills: tool.skills } : {}),
    run: (input, context: CoreToolContext) => {
      // Who the customer is goes only to tools that say they need it (data minimisation).
      const chat = context.chat && {
        ...context.chat,
        customer: tool.needsCustomer ? context.chat.customer : Object.freeze({}),
      };
      const visible: ToolContext = Object.freeze({
        apiVersion: context.apiVersion,
        accountId: context.accountId,
        bot: context.bot,
        ...(chat ? { chat: Object.freeze(chat) } : {}),
        now: context.now,
        signal: context.signal,
      });
      return tool.run(input, visible);
    },
  };
}

function checkTool(tool: CoreTool, taken: Set<string>, owner: string) {
  if (!TOOL_NAME_PATTERN.test(tool.name)) {
    throw new PluginError(`${owner}: "${tool.name}" isn't a valid tool name (snake_case, 3–40)`);
  }
  if (taken.has(tool.name)) throw new PluginError(`${owner}: a tool "${tool.name}" already exists`);
  if (!tool.description.trim() || tool.description.length > TOOL_LIMITS.maxDescriptionChars) {
    throw new PluginError(`${owner}: "${tool.name}" needs a description of 1–1,000 characters`);
  }
  if (typeof (tool.input as { safeParse?: unknown }).safeParse !== 'function') {
    throw new PluginError(`${owner}: "${tool.name}" needs a zod schema as its input`);
  }
  taken.add(tool.name);
}

/** What the AI hears back, as JSON, never longer than the limit. */
function resultText(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? { ok: true });
  } catch {
    text = JSON.stringify({ error: 'unreadable_result' });
  }
  return text.length > TOOL_LIMITS.maxResultChars
    ? `${text.slice(0, TOOL_LIMITS.maxResultChars)}…(cut: too long)`
    : text;
}

const invalidDetails = (error: z.ZodError) =>
  error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
    .join('; ');

export function createToolbox(options: ToolboxOptions = {}): Toolbox {
  const timeoutMs = options.timeoutMs ?? TOOL_LIMITS.timeoutMs;
  const taken = new Set<string>();
  const tools: { tool: CoreTool; parameters: Record<string, unknown> }[] = [];
  for (const tool of options.builtIn ?? BUILT_IN_TOOLS) {
    checkTool(tool, taken, 'Replyo');
    tools.push({ tool, parameters: parametersOf(tool) });
  }
  for (const plugin of options.plugins ?? []) {
    const owner = `plugin "${plugin.name}"`;
    // Typed as v1, but a plugin can be plain JavaScript, or written for another version.
    const version = plugin.apiVersion as number;
    if (version !== PLUGIN_API_VERSION) {
      throw new PluginError(
        `${owner} was written for plugin interface v${version}; this Replyo supports v${PLUGIN_API_VERSION}`,
      );
    }
    for (const pluginTool of plugin.tools) {
      const tool = fromPlugin(pluginTool);
      checkTool(tool, taken, owner);
      tools.push({ tool, parameters: parametersOf(tool) });
    }
  }
  // Tools sharing a rate-limit group count together.
  const groups = new Map<string, string[]>();
  for (const { tool } of tools) {
    if (tool.limit)
      groups.set(tool.limit.group, [...(groups.get(tool.limit.group) ?? []), tool.name]);
  }

  return {
    names: tools.map((t) => t.tool.name),

    async open(db, turn) {
      const settings = await withTenant(db, turn.tenantId, (tx) =>
        getSkillSettings(tx, turn.botId),
      );
      const skills = turn.skills as Partial<Record<Skill, boolean>>;
      const offered = tools.filter(
        ({ tool }) =>
          (!tool.skills?.length || tool.skills.some((skill) => skills[skill] === true)) &&
          (tool.available?.(settings) ?? true),
      );
      const byName = new Map(offered.map((entry) => [entry.tool.name, entry.tool]));
      const effects = noEffects();
      const chat = turn.chat;

      const record = async (tool: string, outcome: ToolOutcome, latencyMs: number) => {
        try {
          await withTenant(db, turn.tenantId, (tx) =>
            tx.insert(toolCalls).values({
              tenantId: turn.tenantId,
              botId: turn.botId,
              conversationId: chat?.conversationId,
              contactId: chat?.contactId,
              // An unknown name from the AI isn't stored as is.
              tool: TOOL_NAME_PATTERN.test(tool) ? tool : 'unknown_tool',
              outcome,
              latencyMs,
            }),
          );
        } catch (err) {
          options.logger?.warn({ err, tool }, 'could not record a tool call');
        }
      };

      /** Calls this customer made in the last hour to tools of the same group. */
      const usedThisHour = async (group: string) => {
        if (!chat) return 0;
        const [row] = await withTenant(db, turn.tenantId, (tx) =>
          tx
            .select({ n: count() })
            .from(toolCalls)
            .where(
              and(
                eq(toolCalls.contactId, chat.contactId),
                inArray(toolCalls.tool, groups.get(group) ?? []),
                inArray(toolCalls.outcome, ['ok', 'error', 'timeout']),
                gte(toolCalls.createdAt, sql`now() - interval '1 hour'`),
              ),
            ),
        );
        return row?.n ?? 0;
      };

      return {
        definitions: offered.map(({ tool, parameters }) => ({
          name: tool.name,
          description: tool.description,
          parameters,
        })),
        effects,
        timezone: settings.timezone,

        async run(call, deadline) {
          const started = Date.now();
          const finish = async (outcome: ToolOutcome, result: unknown): Promise<ToolRun> => {
            await record(call.name, outcome, Date.now() - started);
            return { outcome, content: resultText(result) };
          };
          const tool = byName.get(call.name);
          if (!tool) {
            return finish('invalid', {
              error: 'unknown_tool',
              details: `There is no tool called "${call.name.slice(0, 60)}".`,
            });
          }
          let args: unknown;
          try {
            args = call.arguments.trim() ? JSON.parse(call.arguments) : {};
          } catch {
            return finish('invalid', { error: 'invalid_arguments', details: 'not valid JSON' });
          }
          const parsed = tool.input.safeParse(args);
          if (!parsed.success) {
            return finish('invalid', {
              error: 'invalid_arguments',
              details: invalidDetails(parsed.error),
            });
          }
          const unavailable = {
            error: 'unavailable',
            details: "This tool isn't working right now.",
          };
          try {
            if (tool.limit && (await usedThisHour(tool.limit.group)) >= tool.limit.perHour) {
              return finish('limited', {
                error: 'rate_limited',
                details: 'Too many lookups in the last hour. Ask them to try again later.',
              });
            }
          } catch (err) {
            effects.failures += 1;
            options.logger?.warn({ err, tool: tool.name }, 'could not check a tool limit');
            return finish('error', unavailable);
          }
          // The answer step's budget caps every call too (ARCHITECTURE §6: 20 s in all).
          const timeLeft = Math.min(timeoutMs, (deadline ?? Infinity) - Date.now());
          if (timeLeft <= 0) {
            effects.failures += 1;
            return finish('timeout', unavailable);
          }
          const signal = AbortSignal.timeout(timeLeft);
          const context: CoreToolContext = {
            apiVersion: PLUGIN_API_VERSION,
            accountId: turn.tenantId,
            bot: { id: turn.botId, name: turn.botName },
            ...(chat
              ? {
                  chat: {
                    channel: chat.channel,
                    customer: Object.freeze({ ...chat.identity }),
                    language: chat.language,
                  },
                }
              : {}),
            now: new Date(),
            signal,
            db,
            tenantId: turn.tenantId,
            botId: turn.botId,
            settings,
            ...(chat ? { session: chat } : {}),
            effects,
            services: options.services ?? {},
          };
          const timedOut = new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('tool timed out')), {
              once: true,
            });
          });
          try {
            const result = await Promise.race([tool.run(parsed.data, context), timedOut]);
            effects.used.push(tool.name);
            const run = await finish('ok', result);
            for (const link of run.content.match(URL_PATTERN) ?? []) effects.links.push(link);
            return run;
          } catch (err) {
            effects.failures += 1;
            const outcome = signal.aborted ? 'timeout' : 'error';
            // The tool and what happened; never its input or the customer.
            options.logger?.warn({ err, tool: tool.name, outcome }, 'tool failed');
            return finish(outcome, unavailable);
          }
        },
      };
    },
  };
}
