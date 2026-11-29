import { telegram } from '@replyo/channels';
import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { costMicroUsd } from '@replyo/llm';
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
  type SQL,
} from 'drizzle-orm';
import { accountAnswers } from '../accounts/lifecycle.js';
import { cachedPlans, mayReply, monthStart, type Plan } from '../billing/billing.js';
import { botProfile, type BotSkills } from '../bots.js';
import { hasConsent } from '../consent.js';
import { isTestContact, verifiedIdentityOf } from '../identity.js';
import { recordGap } from '../knowledge/gaps.js';
import { queueReply, type QueueReplyInput } from '../outbound/queue.js';
import * as texts from '../texts.js';
import {
  composeAnswer,
  type AnswerDependencies,
  type AnswerOutcome,
  type ModelCall,
} from './answer.js';
import { spentToday } from './budget.js';
import type { BotProfile, ChannelType, PromptMessage } from './prompt.js';
import { redactSensitive } from './redact.js';
import { startTyping, type TypingDependencies } from './typing.js';
import {
  askedThreeTimes,
  startHandoff,
  toolsKeepFailing,
  unsureLastTime,
  type HandoffReason,
} from '../skills/handoff.js';
import { recordLeadAsk } from '../skills/leads.js';
import { bookingTexts } from '../bookings/notices.js';
import type { ToolChat } from '../skills/tool.js';

export type { AiSettings } from './answer.js';

const { bots, channels, contacts, conversations, kbChunks, llmRuns, messages, tenants } = schema;

/**
 * One AI turn per conversation (ARCHITECTURE §4.3 and §6, D-007):
 * 1. Debounce: a job only runs if its message is still the newest unanswered one.
 * 2. Lease: the conversation row says who is answering; a dead worker's lease expires.
 * 3. Gate: AI mode, not opted out or blocked, consent on Telegram, under the reply caps.
 * 4. The answer (understand → search → answer, answer.ts) happens outside any transaction,
 *    with "typing…" showing — unless the bot is over its daily AI budget.
 * 5. Check before send: a newer message, a human takeover or a lost lease discards the draft.
 */

export interface AiTurnDependencies extends TypingDependencies, AnswerDependencies {
  db: Db;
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
  /** The AI said someone may be in danger: what was sent starts with the 112 line (D-120). */
  emergency?: true;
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

/** Why a limit handed the chat over, for the team: the handoff's note (its reason is "ai"). */
const LIMIT_NOTES = {
  plan_limit: "The plan's AI replies for this month are used up.",
  reply_cap: `The AI sent ${AI_REPLIES_PER_HOUR} replies in this chat within an hour, its limit.`,
} as const;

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
  /** Whether the bot has content to search. */
  hasContent: boolean;
  /** Today's conversation costs reached the bot's daily budget (ARCHITECTURE §12). */
  overBudget: boolean;
  skills: BotSkills;
  /** Who is chatting, for tools: only what the channel vouched for (D-015). */
  chat: ToolChat;
}

type Preparation = { kind: 'ready'; prepared: Prepared } | { kind: 'done'; result: AiTurnResult };

const done = (
  status: AiTurnResult['status'],
  reason?: string,
  sends: string[] = [],
): Preparation => ({
  kind: 'done',
  result: { status, reason, sends },
});

function releaseLease(tx: TenantTx, conversationId: string, owner: string) {
  return tx
    .update(conversations)
    .set({ aiLeaseOwner: null, aiLeaseExpiresAt: null })
    .where(and(eq(conversations.id, conversationId), eq(conversations.aiLeaseOwner, owner)));
}

/** "Delivery Times " and "delivery times" are one topic; greetings and thanks aren't topics. */
export function topicOf(
  understanding: { intent?: string; topic?: string } | undefined,
): string | null {
  if (!understanding?.topic || ['greeting', 'thanks'].includes(understanding.intent ?? '')) {
    return null;
  }
  const topic = understanding.topic.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 100);
  return topic && topic !== 'other' ? topic : null;
}

function settle(tx: TenantTx, ids: string[], aiState: 'answered' | 'skipped' | 'failed') {
  return tx.update(messages).set({ aiState }).where(inArray(messages.id, ids));
}

/**
 * The chat so far as the model reads it, oldest first: the newest `limit` messages (before
 * `before`, when given), only real conversation (no commands or notices), and only replies that
 * really went out. Used by the AI turn and by the inbox's AI drafts, so both read a chat alike.
 */
export async function chatHistory(
  tx: TenantTx,
  conversationId: string,
  options: { before?: Date; limit?: number } = {},
): Promise<PromptMessage[]> {
  const recent = await tx
    .select({ direction: messages.direction, kind: messages.kind, text: messages.text })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.purpose, 'conversation'),
        options.before ? lt(messages.createdAt, options.before) : undefined,
        or(eq(messages.direction, 'inbound'), inArray(messages.status, [...SENT_STATUSES])),
      ),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(options.limit ?? HISTORY_LIMIT);
  return recent.reverse().map((m) => ({
    from: m.direction === 'inbound' ? 'customer' : 'business',
    kind: m.kind,
    // Our replies are stored as Telegram HTML; the model reads plain text.
    text: m.direction === 'outbound' && m.text ? telegram.stripHtml(m.text) : m.text,
  }));
}

async function prepare(
  tx: TenantTx,
  job: AiTurnJob,
  owner: string,
  plans: Plan[],
): Promise<Preparation> {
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
    .select({
      contact: contacts,
      channel: channels,
      bot: bots,
      timezone: tenants.timezone,
      account: { status: tenants.status, closesAt: tenants.closesAt },
    })
    .from(contacts)
    .innerJoin(channels, eq(channels.id, leased.channelId))
    .innerJoin(bots, eq(bots.id, channels.botId))
    .innerJoin(tenants, eq(tenants.id, bots.tenantId))
    .where(eq(contacts.id, leased.contactId));
  const ids = pending.map((m) => m.id);
  const skip = async (reason: string) => {
    await settle(tx, ids, 'skipped');
    await releaseLease(tx, job.conversationId, owner);
    return done('skipped', reason);
  };
  if (!row) return skip('missing');
  const { contact, channel, bot, timezone, account } = row;
  // Suspended by Replyo, or waiting to be deleted: no one is answered, not even the test chat.
  if (!accountAnswers(account)) return skip('account_paused');
  if (leased.mode !== 'ai') return skip('human_mode');
  // The builder's test chat is answered before the bot goes live (Phase 4): only the team can
  // reach it.
  const testChat = channel.type === 'web' && isTestContact(contact.externalId);
  // A paused or draft bot keeps saving messages but doesn't answer (EC-Q07).
  if (bot.status !== 'live' && !testChat) return skip('bot_not_live');
  if (contact.optedOutAt) return skip('opted_out');
  if (contact.blockedAt) return skip('blocked');
  if (channel.status !== 'active' && !testChat) return skip('channel_not_active');
  // Nothing reaches the AI on Telegram before "Agree" (D-037).
  if (channel.type === 'telegram' && !hasConsent(contact)) return skip('no_consent');

  /**
   * A limit stops the AI, but never leaves the customer in silence: a bot with a person behind
   * it hands the chat over, so it reaches the inbox; one without says so — once while the
   * limit lasts (`since`), not once per message.
   */
  const limitReached = async (reason: keyof typeof LIMIT_NOTES, since: SQL) => {
    const lang = texts.languageOf(contact.languageCode);
    const lastPayload = pending.at(-1)!.payload;
    const reply = (text: string, extra: Partial<QueueReplyInput>) =>
      queueReply(tx, {
        tenantId: job.tenantId,
        conversationId: job.conversationId,
        channelId: channel.id,
        text,
        author: 'system',
        purpose: 'conversation',
        ...(typeof lastPayload.thread_id === 'number' ? { threadId: lastPayload.thread_id } : {}),
        ...extra,
      });
    let result: Preparation;
    if (bot.skills.handoff === true) {
      const text = await startHandoff(tx, {
        tenantId: job.tenantId,
        botId: bot.id,
        conversationId: job.conversationId,
        reason: 'ai',
        note: LIMIT_NOTES[reason],
        lang,
        business: bot.name,
      });
      await settle(tx, ids, 'answered');
      result = done('handoff', reason, [await reply(text, { purpose: 'command' })]);
    } else {
      const [told] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, job.conversationId),
            eq(messages.direction, 'outbound'),
            sql`${messages.payload} ->> 'limit_notice' = ${reason}`,
            gte(messages.createdAt, since),
          ),
        )
        .limit(1);
      const notice = told
        ? []
        : [
            await reply(
              // The reply cap lifts within the hour; the plan's replies not before next month.
              texts.aiUnavailableNoHandoff(
                lang,
                bot.name,
                bot.fallbackContact ?? null,
                reason === 'reply_cap',
              ),
              { limitNotice: reason },
            ),
          ];
      await settle(tx, ids, 'skipped');
      result = done('skipped', reason, notice);
    }
    await releaseLease(tx, job.conversationId, owner);
    return result;
  };

  // The plan's AI replies this month (D-111): none left, or the trial over.
  if (!(await mayReply(tx, plans))) {
    return limitReached('plan_limit', sql`${monthStart().toISOString()}::timestamptz`);
  }

  // One query at a time: a transaction is one connection, and node-postgres deprecates (and
  // pg@9 refuses) a second query on a client while the first is still running.
  const [aiReplies] = await tx
    .select({ n: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, job.conversationId),
        eq(messages.author, 'ai'),
        gte(messages.createdAt, sql`now() - interval '1 hour'`),
      ),
    );
  if ((aiReplies?.n ?? 0) >= AI_REPLIES_PER_HOUR) {
    return limitReached('reply_cap', sql`now() - interval '1 hour'`);
  }
  const [inbound] = await tx
    .select({ n: count() })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, job.conversationId),
        eq(messages.direction, 'inbound'),
        gte(messages.createdAt, sql`now() - interval '1 minute'`),
      ),
    );
  if ((inbound?.n ?? 0) > INBOUND_PER_MINUTE) return skip('flood');

  // What this bot's conversations cost since midnight in the account's time zone.
  const spent = await spentToday(tx, bot.id, timezone);
  const [content] = await tx
    .select({ id: kbChunks.id })
    .from(kbChunks)
    .where(eq(kbChunks.botId, bot.id))
    .limit(1);

  // Recent history before this burst, oldest first; only real conversation, only what was sent.
  const history = await chatHistory(tx, job.conversationId, { before: pending[0]!.createdAt });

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
      history,
      channelType: channel.type,
      channelId: channel.id,
      chatId: leased.externalChatId,
      lang: texts.languageOf(contact.languageCode),
      botId: bot.id,
      bot: botProfile(bot),
      hasContent: content !== undefined,
      overBudget: spent >= bot.dailyBudgetMicroUsd,
      skills: bot.skills,
      chat: {
        conversationId: job.conversationId,
        contactId: contact.id,
        channel: channel.type,
        identity: verifiedIdentityOf(contact),
        phoneVerifiedAt: contact.phoneVerifiedAt,
        language: texts.languageOf(contact.languageCode),
      },
    },
  };
}

export async function runAiTurn(
  job: AiTurnJob,
  deps: AiTurnDependencies,
  run: AiTurnRun,
): Promise<AiTurnResult> {
  const { tenantId, conversationId } = job;
  const owner = run.leaseOwner;

  const plans = await cachedPlans(deps.db);
  const preparation = await withTenant(deps.db, tenantId, (tx) => prepare(tx, job, owner, plans));
  if (preparation.kind === 'done') return preparation.result;
  const p = preparation.prepared;
  const pendingIds = p.pending.map((m) => m.id);
  const lastPayload = p.pending.at(-1)!.payload;
  const threadId = typeof lastPayload.thread_id === 'number' ? lastPayload.thread_id : undefined;

  // The same question three times: the AI isn't helping, so a person takes over without another
  // AI call (EC-D18, D-086).
  const repeated =
    p.bot.handoff &&
    !p.overBudget &&
    askedThreeTimes(
      p.history,
      p.pending.map((m) => ({ from: 'customer' as const, kind: m.kind, text: m.text })),
    );
  let answer: AnswerOutcome | undefined;
  if (p.overBudget) {
    // IDs only: worth a look, and the owner may want a higher budget.
    deps.logger.warn({ tenant_id: tenantId, bot_id: p.botId }, 'bot is over its daily AI budget');
  } else if (!repeated) {
    // 4. The answer: outside any transaction, redacted, with "typing…" showing.
    const stopTyping = await startTyping(deps, {
      tenantId,
      channelId: p.channelId,
      chatId: p.chatId,
      threadId,
      replyingTo: p.pending.at(-1)!.providerMessageId ?? undefined,
      conversationId,
    });
    try {
      answer = await composeAnswer(deps, {
        tenantId,
        botId: p.botId,
        bot: p.bot,
        channel: p.channelType,
        history: p.history.map((m) => ({ ...m, text: m.text && redactSensitive(m.text) })),
        latest: p.pending.map((m) => ({
          from: 'customer',
          kind: m.kind,
          text: m.text && redactSensitive(m.text),
        })),
        hasContent: p.hasContent,
        skills: p.skills,
        chat: p.chat,
      });
    } finally {
      stopTyping();
    }
  }
  const llmFailure = answer?.failure;
  const llmDecision = answer?.decision;
  const failureKind = llmFailure?.kind ?? 'invalid_output';

  /**
   * One `llm_runs` row per model call; a failed call says so, the rest share the turn's fate —
   * except a tool round, which is a step towards the reply, not one: the plan counts AI replies
   * as reply calls that "replied" (D-111), exactly one per answer the customer sees.
   */
  const record = (tx: TenantTx, outcome: (typeof llmRuns.$inferInsert)['outcome']) => {
    const calls: ModelCall[] = answer?.calls ?? [];
    if (calls.length === 0) return Promise.resolve();
    return tx.insert(llmRuns).values(
      calls.map((call) => ({
        tenantId,
        botId: p.botId,
        conversationId,
        purpose: call.purpose,
        provider: deps.llm.name,
        model: call.model,
        inputTokens: call.usage.inputTokens,
        cachedInputTokens: call.usage.cachedInputTokens,
        outputTokens: call.usage.outputTokens,
        reasoningTokens: call.usage.reasoningTokens,
        costMicroUsd: costMicroUsd(call.model, call.usage) ?? null,
        latencyMs: call.latencyMs,
        outcome: call.errorCode ? ('error' as const) : call.toolRound ? 'no_reply' : outcome,
        errorCode: call.errorCode,
        ...(call.purpose === 'reply' && answer
          ? {
              chunkIds: answer.hits.map((hit) => hit.chunkId),
              searchConfidence: answer.confidence,
            }
          : {}),
      })),
    );
  };

  // An outage on a non-final attempt: retry later (the circuit breaker's "open" means don't).
  if (llmFailure?.retryable && llmFailure.kind !== 'circuit_open' && !run.isLastAttempt) {
    await withTenant(deps.db, tenantId, async (tx) => {
      await record(tx, 'error');
      await releaseLease(tx, conversationId, owner);
    });
    throw new RetryableAiError(llmFailure.kind, llmFailure.retryAfterMs);
  }
  if (answer && !llmDecision) {
    // The provider was down or its answer unusable, for good: worth a look (IDs, the kind).
    deps.logger.warn(
      { tenant_id: tenantId, bot_id: p.botId, conversation_id: conversationId, kind: failureKind },
      'the AI could not answer',
    );
  }

  // 5. Check before send, then save everything in one transaction.
  return withTenant(deps.db, tenantId, async (tx): Promise<AiTurnResult> => {
    const [conversation] = await tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .for('update');
    const discard = async (reason: string): Promise<AiTurnResult> => {
      await record(tx, 'discarded');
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

    // The customer just shared their phone (D-036): the button goes away with our next reply.
    const sharedPhone = p.pending.some((m) => m.kind === 'contact');
    const reply = (
      text: string,
      author: 'ai' | 'system',
      purpose: 'conversation' | 'command',
      extra: Pick<QueueReplyInput, 'sources' | 'replyKeyboard' | 'notSure'> = {},
    ) =>
      queueReply(tx, {
        tenantId,
        conversationId,
        channelId: p.channelId,
        text,
        author,
        purpose,
        threadId,
        ...(extra.sources && extra.sources.length > 0 ? { sources: extra.sources } : {}),
        ...(extra.notSure ? { notSure: true } : {}),
        ...(extra.replyKeyboard
          ? { replyKeyboard: extra.replyKeyboard }
          : sharedPhone && p.channelType === 'telegram'
            ? { replyKeyboard: { remove: true as const } }
            : {}),
      });
    const lang: texts.Lang = answer?.understanding?.language === 'hi' ? 'hi' : p.lang;
    // Someone may be in danger (D-120): whatever this turn sends starts with code's own 112/108
    // line. It used to be the AI's words, and a handover's fixed text replaced them.
    const emergency = answer?.emergency === true;
    const urgent = (text: string) => (emergency ? texts.emergencyFirst(lang, text) : text);
    // The AI's short label for what was asked (Insights' top questions, D-112), kept on the
    // customer's own messages so retention and erasure take it with them. Not for hellos.
    const topic = topicOf(answer?.understanding);
    if (topic) await tx.update(messages).set({ topic }).where(inArray(messages.id, pendingIds));
    const gap = () =>
      // Not in the bot's content: on the owner's gap list (ARCHITECTURE §7).
      recordGap(tx, {
        tenantId,
        botId: p.botId,
        question: p.pending.map((m) => m.text ?? '').join('\n'),
        queryEn: answer?.understanding?.search_query_en,
        embedding: answer?.queryEmbedding,
      });

    // Handoff triggers (D-086), for bots with a person behind them, decided by code: the
    // budget is used up, the same question three times, the AI couldn't answer at all (§4.8),
    // the person asked or the AI decided (angry included), a tool keeps failing, or the AI is
    // unsure twice in a row.
    let handoff: { reason: HandoffReason; note?: string } | undefined;
    if (p.bot.handoff) {
      if (p.overBudget) handoff = { reason: 'budget' };
      // Someone may be in danger: a person looks at once, whatever the AI decided (D-120).
      else if (emergency) {
        const note = answer?.effects?.handoff?.note;
        handoff = {
          reason: answer?.handoffReason ?? 'ai',
          note: note ? `${texts.EMERGENCY_NOTE} ${note}` : texts.EMERGENCY_NOTE,
        };
      } else if (repeated) handoff = { reason: 'repeated' };
      else if (!llmDecision) {
        handoff = { reason: 'ai', note: `The AI could not answer (${failureKind}).` };
      } else if (llmDecision.needs_human) {
        const note = answer?.effects?.handoff?.note;
        handoff = { reason: answer?.handoffReason ?? 'ai', ...(note ? { note } : {}) };
      } else if (!llmDecision.no_reply && !answer?.effects?.identityNeeded) {
        if (await toolsKeepFailing(tx, conversationId)) handoff = { reason: 'tool_failing' };
        else if (llmDecision.not_sure && (await unsureLastTime(tx, conversationId))) {
          handoff = { reason: 'unsure' };
        }
      }
    }

    let result: AiTurnResult;
    if (handoff) {
      await record(tx, 'handoff');
      const text = await startHandoff(tx, {
        tenantId,
        botId: p.botId,
        conversationId,
        reason: handoff.reason,
        ...(handoff.note ? { note: handoff.note } : {}),
        lang,
        business: p.bot.name,
      });
      const id = await reply(urgent(text), 'system', 'command');
      if (handoff.reason === 'unsure') await gap();
      await settle(tx, pendingIds, 'answered');
      result = { status: 'handoff', reason: handoff.reason, sends: [id] };
    } else if (!llmDecision) {
      // No person behind this bot (D-050): over budget, the provider is down, or its answer was
      // unusable — say so politely, promising no one (§4.8). Asking again won't help before
      // midnight once the budget is used up.
      await record(tx, 'error');
      const id = await reply(
        urgent(
          texts.aiUnavailableNoHandoff(
            p.lang,
            p.bot.name,
            p.bot.fallbackContact ?? null,
            !p.overBudget,
          ),
        ),
        'system',
        'conversation',
      );
      await settle(tx, pendingIds, 'failed');
      result = {
        status: 'fallback',
        reason: p.overBudget ? 'over_budget' : failureKind,
        sends: [id],
      };
    } else if (llmDecision.needs_human && !p.bot.handoff) {
      // No person behind this bot (D-050): say so, and share the owner's contact (EC-Q03). A
      // fixed text, not the AI's answer: it isn't counted as an AI reply.
      await record(tx, 'no_reply');
      const id = await reply(
        urgent(texts.noHandoffText(p.lang, p.bot.name, p.bot.fallbackContact ?? null)),
        'system',
        'conversation',
      );
      await settle(tx, pendingIds, 'answered');
      result = { status: 'replied', reason: 'no_handoff', sends: [id] };
    } else if (answer?.effects?.identityNeeded) {
      // How a customer proves who they are is code's call, not the AI's words (D-082): a fixed
      // message (not counted as an AI reply), and on Telegram the "Share my phone number"
      // button (D-036).
      await record(tx, 'no_reply');
      const share = answer.effects.identityNeeded === 'share_phone';
      const id = await reply(
        urgent(
          share ? texts.sharePhoneAsk(lang, p.bot.name) : texts.loginForOrders(lang, p.bot.name),
        ),
        'system',
        'conversation',
        share ? { replyKeyboard: { requestPhone: texts.sharePhoneButton(lang) } } : {},
      );
      await settle(tx, pendingIds, 'answered');
      result = { status: 'replied', reason: 'identity_needed', sends: [id] };
    } else if (llmDecision.no_reply && !emergency && !answer?.effects?.bookings?.length) {
      // (An emergency is never left unanswered: the reply below is then the 112 line alone. Nor
      // is a booking a tool just made: its summary or confirmation goes out below.)
      await record(tx, 'no_reply');
      await settle(tx, pendingIds, 'skipped');
      result = { status: 'no_reply', sends: [] };
    } else {
      // Every reply is stored as Telegram HTML and rendered per app when sent (ARCHITECTURE
      // §18.1): the model's text is escaped, so "<WELCOME10>" is a code, not a tag, everywhere.
      let text = telegram.escapeHtml(answer!.reply);
      let replyKeyboard: QueueReplyInput['replyKeyboard'];
      if (answer!.effects?.leadConsent) {
        // The consent line is code's, fixed and versioned, under every request for a lead's
        // details (D-087); on Telegram the phone can be shared with one tap.
        const ask = answer!.reply.trim() ? text : texts.leadAsk(lang, p.bot.name);
        text = `${ask}\n\n${texts.leadConsentLine(lang, p.bot.name)}`;
        if (p.channelType === 'telegram') {
          replyKeyboard = { requestPhone: texts.sharePhoneButton(lang) };
        }
      }
      const bookingNotices = answer!.effects?.bookings ?? [];
      if (bookingNotices.length > 0) {
        // What the booking tools did, in code's own words (docs/BOOKINGS.md §6): the summary to
        // say yes to, the confirmation — read from the bookings themselves, so a time or a
        // price is never the AI's.
        const fixed = await bookingTexts(tx, bookingNotices, lang);
        text = [text.trim() ? text : '', ...fixed].filter(Boolean).join('\n\n');
      }
      if (!text.trim() && !emergency) {
        // Nothing to send after all: the booking a tool made changed before its text could go
        // (a newer hold replaced it). The next message gets a fresh answer.
        await record(tx, 'no_reply');
        await settle(tx, pendingIds, 'skipped');
        result = { status: 'no_reply', sends: [] };
      } else {
        await record(tx, 'replied');
        const id = await reply(urgent(text), 'ai', 'conversation', {
          sources: answer!.sources,
          notSure: llmDecision.not_sure,
          ...(replyKeyboard ? { replyKeyboard } : {}),
        });
        const lead = answer!.effects?.leadConsent;
        if (lead) {
          // The ask exists only with the message that shows the consent line (D-087).
          await recordLeadAsk(tx, {
            tenantId,
            botId: p.botId,
            conversationId,
            contactId: p.chat.contactId,
            consentMessageId: id,
            ...(lead.interest ? { interest: lead.interest } : {}),
          });
        }
        if (llmDecision.not_sure) await gap();
        await settle(tx, pendingIds, 'answered');
        result = {
          status: 'replied',
          ...(llmDecision.not_sure ? { reason: 'not_sure' } : {}),
          sends: [id],
        };
      }
    }
    if (emergency) result.emergency = true;
    await releaseLease(tx, conversationId, owner);
    return result;
  });
}
