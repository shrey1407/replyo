import { telegram } from '@replyo/channels';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import {
  costMicroUsd,
  LlmError,
  NO_USAGE,
  type LlmProvider,
  type LlmUsage,
  type ReasoningEffort,
} from '@replyo/llm';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { hasConsent } from '../consent.js';
import { queueReply } from '../outbound/queue.js';
import * as texts from '../texts.js';
import {
  conversationTurns,
  REPLY_OUTPUT,
  ReplyDecision,
  systemPrompt,
  type BotProfile,
  type ChannelType,
  type PromptMessage,
} from './prompt.js';
import { redactSensitive } from './redact.js';
import { startTyping, type TypingDependencies } from './typing.js';

const { bots, channels, contacts, conversations, llmRuns, messages } = schema;

/**
 * One AI turn per conversation (ARCHITECTURE §4.3 and §6, D-007):
 * 1. Debounce: a job only runs if its message is still the newest unanswered one.
 * 2. Lease: the conversation row says who is answering; a dead worker's lease expires.
 * 3. Gate: AI mode, not opted out or blocked, consent on Telegram, under the reply caps.
 * 4. The model call happens outside any transaction, with "typing…" showing.
 * 5. Check before send: a newer message, a human takeover or a lost lease discards the draft.
 */

export interface AiSettings {
  model: string;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface AiTurnDependencies extends TypingDependencies {
  db: Db;
  llm: LlmProvider;
  ai: AiSettings;
  logger: { warn(obj: object, msg?: string): void };
}

export interface AiTurnJob {
  tenantId: string;
  conversationId: string;
  messageId: string;
}

export interface AiTurnRun {
  /** Unique per job (the queue's job ID): owns the lease, and can take it back on a retry. */
  leaseOwner: string;
  isLastAttempt: boolean;
}

export interface AiTurnResult {
  status:
    | 'replied'
    | 'no_reply'
    | 'handoff'
    | 'fallback'
    | 'skipped'
    | 'superseded'
    | 'nothing_to_do'
    | 'discarded';
  reason?: string;
  /** Outbound messages to put on the send queue. */
  sends: string[];
}

/** Another turn holds this conversation: try again shortly, without using up a retry. */
export class AiTurnBusyError extends Error {
  constructor(readonly waitMs = 2_000) {
    super('another AI turn is answering this conversation');
    this.name = 'AiTurnBusyError';
  }
}

/** The LLM was down, slow or busy: the queue retries the turn later. */
export class RetryableAiError extends Error {
  constructor(
    readonly reason: string,
    readonly retryAfterMs?: number,
  ) {
    super(`AI turn will be retried: ${reason}`);
    this.name = 'RetryableAiError';
  }
}

const LEASE_SECONDS = 60;
const HISTORY_LIMIT = 12;
/** Bot-to-bot loops and runaway chats (§4.6). */
const AI_REPLIES_PER_HOUR = 15;
const INBOUND_PER_MINUTE = 20;
const SENT_STATUSES = ['sent', 'delivered', 'read'] as const;

type Pending = Pick<
  typeof messages.$inferSelect,
  'id' | 'kind' | 'text' | 'payload' | 'providerMessageId'
>;

interface Prepared {
  pending: Pending[];
  history: PromptMessage[];
  channelType: ChannelType;
  channelId: string;
  chatId: string;
  lang: texts.Lang;
  botId: string;
  bot: BotProfile;
}

type Preparation = { kind: 'ready'; prepared: Prepared } | { kind: 'done'; result: AiTurnResult };

const done = (status: AiTurnResult['status'], reason?: string): Preparation => ({
  kind: 'done',
  result: { status, reason, sends: [] },
});

function releaseLease(tx: TenantTx, conversationId: string, owner: string) {
  return tx
    .update(conversations)
    .set({ aiLeaseOwner: null, aiLeaseExpiresAt: null })
    .where(and(eq(conversations.id, conversationId), eq(conversations.aiLeaseOwner, owner)));
}

function settle(tx: TenantTx, ids: string[], aiState: 'answered' | 'skipped' | 'failed') {
  return tx.update(messages).set({ aiState }).where(inArray(messages.id, ids));
}

async function prepare(tx: TenantTx, job: AiTurnJob, owner: string): Promise<Preparation> {
  // In arrival order: each arrival scheduled its own job, so the latest arrival's job is the
  // last to run, and it answers the whole burst (trailing debounce, D-007).
  const pending = await tx
    .select({
      id: messages.id,
      kind: messages.kind,
      text: messages.text,
      payload: messages.payload,
      createdAt: messages.createdAt,
      providerTimestamp: messages.providerTimestamp,
      providerSeq: messages.providerSeq,
      providerMessageId: messages.providerMessageId,
    })
    .from(messages)
    .where(and(eq(messages.conversationId, job.conversationId), eq(messages.aiState, 'pending')))
    .orderBy(asc(messages.createdAt), asc(messages.id));
  if (pending.length === 0) return done('nothing_to_do');
  if (pending.at(-1)!.id !== job.messageId) return done('superseded');
  // ...but the model reads the burst in the order the customer wrote it.
  const written = [...pending].sort(
    (a, b) =>
      (a.providerTimestamp?.getTime() ?? 0) - (b.providerTimestamp?.getTime() ?? 0) ||
      (a.providerSeq ?? 0) - (b.providerSeq ?? 0) ||
      a.createdAt.getTime() - b.createdAt.getTime(),
  );

  const [leased] = await tx
    .update(conversations)
    .set({
      aiLeaseOwner: owner,
      aiLeaseExpiresAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
    })
    .where(
      and(
        eq(conversations.id, job.conversationId),
        or(
          isNull(conversations.aiLeaseExpiresAt),
          lt(conversations.aiLeaseExpiresAt, sql`now()`),
          eq(conversations.aiLeaseOwner, owner),
        ),
      ),
    )
    .returning();
  if (!leased) throw new AiTurnBusyError();

  const [row] = await tx
    .select({ contact: contacts, channel: channels, bot: bots })
    .from(contacts)
    .innerJoin(channels, eq(channels.id, leased.channelId))
    .innerJoin(bots, eq(bots.id, channels.botId))
    .where(eq(contacts.id, leased.contactId));
  const ids = pending.map((m) => m.id);
  const skip = async (reason: string) => {
    await settle(tx, ids, 'skipped');
    await releaseLease(tx, job.conversationId, owner);
    return done('skipped', reason);
  };
  if (!row) return skip('missing');
  const { contact, channel, bot } = row;
  if (leased.mode !== 'ai') return skip('human_mode');
  // A paused or draft bot keeps saving messages but doesn't answer (EC-Q07).
  if (bot.status !== 'live') return skip('bot_not_live');
  if (contact.optedOutAt) return skip('opted_out');
  if (contact.blockedAt) return skip('blocked');
  if (channel.status !== 'active') return skip('channel_not_active');
  // Nothing reaches the AI on Telegram before "Agree" (D-037).
  if (channel.type === 'telegram' && !hasConsent(contact)) return skip('no_consent');

  const [[aiReplies], [inbound]] = await Promise.all([
    tx
      .select({ n: count() })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, job.conversationId),
          eq(messages.author, 'ai'),
          gte(messages.createdAt, sql`now() - interval '1 hour'`),
        ),
      ),
    tx
      .select({ n: count() })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, job.conversationId),
          eq(messages.direction, 'inbound'),
          gte(messages.createdAt, sql`now() - interval '1 minute'`),
        ),
      ),
  ]);
  if ((aiReplies?.n ?? 0) >= AI_REPLIES_PER_HOUR) return skip('reply_cap');
  if ((inbound?.n ?? 0) > INBOUND_PER_MINUTE) return skip('flood');

  // Recent history before this burst, oldest first; only real conversation, only what was sent.
  const firstPending = pending[0]!;
  const recent = await tx
    .select({ direction: messages.direction, kind: messages.kind, text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, job.conversationId),
        eq(messages.purpose, 'conversation'),
        lt(messages.createdAt, firstPending.createdAt),
        or(eq(messages.direction, 'inbound'), inArray(messages.status, [...SENT_STATUSES])),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(HISTORY_LIMIT);

  return {
    kind: 'ready',
    prepared: {
      pending: written.map(({ id, kind, text, payload, providerMessageId }) => ({
        id,
        kind,
        text,
        payload,
        providerMessageId,
      })),
      history: recent.reverse().map((m) => ({
        from: m.direction === 'inbound' ? 'customer' : 'business',
        kind: m.kind,
        // Our replies are stored as Telegram HTML; the model reads plain text.
        text: m.direction === 'outbound' && m.text ? telegram.stripHtml(m.text) : m.text,
      })),
      channelType: channel.type,
      channelId: channel.id,
      chatId: leased.externalChatId,
      lang: texts.languageOf(contact.languageCode),
      botId: bot.id,
      bot: {
        name: bot.name,
        template: bot.template,
        description: bot.description,
        instructions: bot.instructions,
        tone: bot.tone,
        language: bot.language,
        grounded: bot.grounded,
        healthTopics: bot.healthTopics,
        handoff: bot.skills.handoff === true,
        fallbackContact: bot.fallbackContact,
      },
    },
  };
}

/** Our reply, in the channel's format. Telegram replies are HTML, so model text is escaped. */
function formatForChannel(channel: ChannelType, text: string): string {
  return channel === 'telegram' ? telegram.escapeHtml(text) : text;
}

export async function runAiTurn(
  job: AiTurnJob,
  deps: AiTurnDependencies,
  run: AiTurnRun,
): Promise<AiTurnResult> {
  const { tenantId, conversationId } = job;
  const owner = run.leaseOwner;

  const preparation = await withTenant(deps.db, tenantId, (tx) => prepare(tx, job, owner));
  if (preparation.kind === 'done') return preparation.result;
  const p = preparation.prepared;
  const pendingIds = p.pending.map((m) => m.id);
  const lastPayload = p.pending.at(-1)!.payload;
  const threadId = typeof lastPayload.thread_id === 'number' ? lastPayload.thread_id : undefined;

  const record = (
    tx: TenantTx,
    outcome: (typeof llmRuns.$inferInsert)['outcome'],
    extra: { model?: string; usage?: LlmUsage; latencyMs?: number; errorCode?: string },
  ) => {
    const usage = extra.usage ?? NO_USAGE;
    const model = extra.model ?? deps.ai.model;
    return tx.insert(llmRuns).values({
      tenantId,
      botId: p.botId,
      conversationId,
      purpose: 'reply',
      provider: deps.llm.name,
      model,
      inputTokens: usage.inputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      costMicroUsd: costMicroUsd(model, usage) ?? null,
      latencyMs: extra.latencyMs ?? 0,
      outcome,
      errorCode: extra.errorCode,
    });
  };

  // 4. The model call: outside any transaction, redacted, with "typing…" showing.
  const request = {
    model: deps.ai.model,
    reasoningEffort: deps.ai.reasoningEffort,
    maxOutputTokens: deps.ai.maxOutputTokens,
    timeoutMs: deps.ai.timeoutMs,
    output: REPLY_OUTPUT,
    system: systemPrompt(p.bot, p.channelType),
    messages: conversationTurns(
      p.history.map((m) => ({ ...m, text: m.text && redactSensitive(m.text) })),
      p.pending.map((m) => ({
        from: 'customer',
        kind: m.kind,
        text: m.text && redactSensitive(m.text),
      })),
    ),
  };

  const stopTyping = await startTyping(deps, {
    tenantId,
    channelId: p.channelId,
    chatId: p.chatId,
    threadId,
    replyingTo: p.pending.at(-1)!.providerMessageId ?? undefined,
  });
  let decision: ReplyDecision | undefined;
  let failure: LlmError | undefined;
  let meta: { model?: string; usage?: LlmUsage; latencyMs?: number } = {};
  try {
    const result = await deps.llm.complete(request);
    meta = { model: result.model, usage: result.usage, latencyMs: result.latencyMs };
    const parsed = ReplyDecision.safeParse(result.json);
    if (!parsed.success) failure = new LlmError('invalid_output', 'the reply had the wrong shape');
    else if (!parsed.data.no_reply && !parsed.data.needs_human && !parsed.data.reply.trim()) {
      failure = new LlmError('invalid_output', 'the reply was empty');
    } else decision = parsed.data;
  } catch (err) {
    failure = err instanceof LlmError ? err : new LlmError('network', 'unexpected LLM failure');
  } finally {
    stopTyping();
  }

  const llmFailure = failure;
  const llmDecision = decision;
  const usage = meta;

  // An outage on a non-final attempt: retry later (the circuit breaker's "open" means don't).
  if (llmFailure?.retryable && llmFailure.kind !== 'circuit_open' && !run.isLastAttempt) {
    await withTenant(deps.db, tenantId, async (tx) => {
      await record(tx, 'error', { ...usage, errorCode: llmFailure.kind });
      await releaseLease(tx, conversationId, owner);
    });
    throw new RetryableAiError(llmFailure.kind, llmFailure.retryAfterMs);
  }

  // 5. Check before send, then save everything in one transaction.
  return withTenant(deps.db, tenantId, async (tx): Promise<AiTurnResult> => {
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for('update');
    const discard = async (reason: string): Promise<AiTurnResult> => {
      await record(tx, 'discarded', usage);
      await releaseLease(tx, conversationId, owner);
      return { status: 'discarded', reason, sends: [] };
    };
    // Our lease expired and another turn took the chat over: it answers, not us.
    if (!conversation || conversation.aiLeaseOwner !== owner) return discard('lease_lost');
    // A newer message arrived while the model was writing: leave everything pending, and the
    // newer message's own job answers the whole burst (D-007).
    const [newer] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.aiState, 'pending'),
          notInArray(messages.id, pendingIds),
        ),
      )
      .limit(1);
    if (newer) return discard('newer_message');
    // A person took over meanwhile: the AI stays quiet (D-017).
    if (conversation.mode !== 'ai') {
      await settle(tx, pendingIds, 'skipped');
      return discard('human_took_over');
    }

    const reply = (text: string, author: 'ai' | 'system', purpose: 'conversation' | 'command') =>
      queueReply(tx, {
        tenantId,
        conversationId,
        channelId: p.channelId,
        text,
        author,
        purpose,
        threadId,
      });

    let result: AiTurnResult;
    if (llmFailure || !llmDecision) {
      // The provider is down, or its answer was unusable: say so politely (§4.8).
      await record(tx, 'error', { ...usage, errorCode: llmFailure?.kind ?? 'invalid_output' });
      const id = await reply(texts.aiUnavailable(p.lang, p.bot.name), 'system', 'conversation');
      await settle(tx, pendingIds, 'failed');
      result = { status: 'fallback', reason: llmFailure?.kind, sends: [id] };
    } else if (llmDecision.needs_human && !p.bot.handoff) {
      // No person behind this bot (D-050): say so, and share the owner's contact (EC-Q03).
      await record(tx, 'replied', usage);
      const id = await reply(
        texts.noHandoffText(p.lang, p.bot.name, p.bot.fallbackContact ?? null),
        'system',
        'conversation',
      );
      await settle(tx, pendingIds, 'answered');
      result = { status: 'replied', reason: 'no_handoff', sends: [id] };
    } else if (llmDecision.needs_human) {
      await tx
        .update(conversations)
        .set({ mode: 'human' })
        .where(eq(conversations.id, conversationId));
      await record(tx, 'handoff', usage);
      const id = await reply(texts.handoffText(p.lang, p.bot.name), 'system', 'command');
      await settle(tx, pendingIds, 'answered');
      result = { status: 'handoff', sends: [id] };
    } else if (llmDecision.no_reply) {
      await record(tx, 'no_reply', usage);
      await settle(tx, pendingIds, 'skipped');
      result = { status: 'no_reply', sends: [] };
    } else {
      await record(tx, 'replied', usage);
      const id = await reply(
        formatForChannel(p.channelType, llmDecision.reply.trim()),
        'ai',
        'conversation',
      );
      await settle(tx, pendingIds, 'answered');
      result = { status: 'replied', sends: [id] };
    }
    await releaseLease(tx, conversationId, owner);
    return result;
  });
}
