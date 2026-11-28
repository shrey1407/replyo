import { schema, withTenant, type Db } from '@replyo/db';
import { costMicroUsd, type LlmProvider } from '@replyo/llm';
import { eq } from 'drizzle-orm';
import {
  composeAnswer,
  type AiSettings,
  type AnswerDependencies,
  type AnswerSource,
} from '../ai/answer.js';
import { spentToday } from '../ai/budget.js';
import type { PromptMessage } from '../ai/prompt.js';
import { redactSensitive } from '../ai/redact.js';
import { chatHistory } from '../ai/turn.js';
import { BillingError, cachedPlans, entitlementsIn } from '../billing/billing.js';
import { botProfile } from '../bots.js';
import * as texts from '../texts.js';
import { AGENT_REPLY_MAX, InboxError, replyRule } from './inbox.js';

const { bots, channels, contacts, conversations, kbChunks, llmRuns, tenants } = schema;

/**
 * AI drafts (the inbox): the bot writes a reply to a chat from its own content and the chat so
 * far; the person checks it, changes it and sends it as their own reply. A draft is never sent by
 * itself and never acts: it gets no tools, so no tickets, leads, handoffs or anything else.
 *
 * It is the bot's own answer (composeAnswer: understand, search, answer), as the AI turn runs
 * it, with two differences: the understand step's shortcuts are skipped — someone who asked for
 * a person, or is upset, has one now — and the prompt says the reply is a draft for the team.
 *
 * Each model call is an `llm_runs` row like any other, the answer's with purpose 'draft': they
 * count against the bot's daily AI budget, which is checked first, but not against the plan's AI
 * replies (purpose 'reply' only, D-111). None of them is a reply the AI sent. The draft's row ID
 * goes back to the browser with the text, and comes back with the reply it became, which then
 * keeps how much of it the person changed (draft-edits.ts).
 */

export interface AiDraftDependencies {
  db: Db;
  llm: LlmProvider;
  ai: AiSettings;
  embedding: AnswerDependencies['embedding'];
}

export interface AiDraft {
  /** The draft's own `llm_runs` row: sent back with the reply, so its edits can be measured. */
  id: string;
  /** Plain text for the reply box: links checked, and a "More:" link to the page it used. */
  text: string;
  /** The pieces of the bot's content it used. */
  sources: AnswerSource[];
  /** The AI said it isn't sure: worth a closer look before sending. */
  notSure: boolean;
}

/** The newest messages the AI reads: their messages since the last reply, and the chat before. */
const DRAFT_MESSAGES = 20;

export async function draftReply(
  deps: AiDraftDependencies,
  tenantId: string,
  input: { conversationId: string },
): Promise<AiDraft> {
  const plans = await cachedPlans(deps.db);
  const chat = await withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx
      .select({
        conversation: conversations,
        bot: bots,
        channelType: channels.type,
        channelStatus: channels.status,
        blockedAt: contacts.blockedAt,
        account: { status: tenants.status, closesAt: tenants.closesAt },
        timezone: tenants.timezone,
      })
      .from(conversations)
      .innerJoin(bots, eq(bots.id, conversations.botId))
      .innerJoin(channels, eq(channels.id, conversations.channelId))
      .innerJoin(contacts, eq(contacts.id, conversations.contactId))
      .innerJoin(tenants, eq(tenants.id, conversations.tenantId))
      .where(eq(conversations.id, input.conversationId));
    if (!row) throw new InboxError('not_found', 'That conversation was not found.');
    // A draft that can't be sent is no help: the same reason the reply box gives.
    const rule = replyRule({ ...row, lastInboundAt: row.conversation.lastInboundAt });
    if (!rule.allowed) throw new InboxError(rule.code, rule.message);
    // No plan, no AI (D-111): a draft is the AI too, even if it isn't one of the plan's replies.
    const { lapsed } = await entitlementsIn(tx, plans);
    if (lapsed) {
      throw new BillingError(
        'plan_limit',
        lapsed === 'trial_ended'
          ? "The free trial has ended, so the AI can't write drafts. Choose a plan on the Billing page."
          : "This account has no paid plan right now, so the AI can't write drafts. Choose one on the Billing page.",
      );
    }
    if ((await spentToday(tx, row.bot.id, row.timezone)) >= row.bot.dailyBudgetMicroUsd) {
      throw new InboxError(
        'over_budget',
        `${row.bot.name} has used up today's AI budget, so it can't write a draft. Write this reply yourself: the budget starts again at midnight.`,
      );
    }
    const [content] = await tx
      .select({ id: kbChunks.id })
      .from(kbChunks)
      .where(eq(kbChunks.botId, row.bot.id))
      .limit(1);
    const recent = await chatHistory(tx, input.conversationId, { limit: DRAFT_MESSAGES });
    return { ...row, hasContent: content !== undefined, recent };
  });

  // What to answer: their messages since the last reply; before them, the chat so far.
  let since = chat.recent.length;
  while (since > 0 && chat.recent[since - 1]!.from === 'customer') since -= 1;
  if (since === chat.recent.length) {
    throw new InboxError(
      'nothing_to_answer',
      "They haven't written since the last reply, so there's nothing for a draft to answer yet.",
    );
  }
  const redacted = (m: PromptMessage): PromptMessage => ({
    ...m,
    text: m.text && redactSensitive(m.text),
  });
  const answer = await composeAnswer(
    // Only what answering needs. No tools: a draft never acts (no tickets, leads, handoffs).
    { db: deps.db, llm: deps.llm, ai: deps.ai, embedding: deps.embedding },
    {
      tenantId,
      botId: chat.bot.id,
      // The chat is with a person already: there is no one to hand it to.
      bot: { ...botProfile(chat.bot), handoff: false },
      channel: chat.channelType,
      history: chat.recent.slice(0, since).map(redacted),
      latest: chat.recent.slice(since).map(redacted),
      hasContent: chat.hasContent,
      draft: true,
    },
  );

  // Every call is recorded, a failed one too: each counts against the bot's budget.
  const runs =
    answer.calls.length === 0
      ? []
      : await withTenant(deps.db, tenantId, (tx) =>
          tx
            .insert(llmRuns)
            .values(
              answer.calls.map((call) => ({
                tenantId,
                botId: chat.bot.id,
                conversationId: input.conversationId,
                purpose: call.purpose === 'reply' ? ('draft' as const) : call.purpose,
                provider: deps.llm.name,
                model: call.model,
                inputTokens: call.usage.inputTokens,
                cachedInputTokens: call.usage.cachedInputTokens,
                outputTokens: call.usage.outputTokens,
                reasoningTokens: call.usage.reasoningTokens,
                costMicroUsd: costMicroUsd(call.model, call.usage) ?? null,
                latencyMs: call.latencyMs,
                // Nothing was sent: a person may send it later, as their own reply.
                outcome: call.errorCode ? ('error' as const) : ('no_reply' as const),
                errorCode: call.errorCode,
                ...(call.purpose === 'reply'
                  ? {
                      chunkIds: answer.hits.map((hit) => hit.chunkId),
                      searchConfidence: answer.confidence,
                    }
                  : {}),
              })),
            )
            .returning({ id: llmRuns.id, purpose: llmRuns.purpose, errorCode: llmRuns.errorCode }),
        );

  if (answer.failure || !answer.decision) {
    throw new InboxError(
      'ai_unavailable',
      "The AI can't write a draft right now. Try again in a moment, or write the reply yourself.",
    );
  }
  // Someone may be in danger: the draft starts with the same 112 line every bot message does
  // (D-120), so the person sending it doesn't have to remember the numbers.
  const lang: texts.Lang = answer.understanding?.language === 'hi' ? 'hi' : 'en';
  const reply = answer.emergency ? texts.emergencyFirst(lang, answer.reply) : answer.reply;
  const text = reply.trim().slice(0, AGENT_REPLY_MAX);
  const run = runs.find((r) => r.purpose === 'draft' && !r.errorCode);
  // The prompt asks for a reply every time; a model that still gives none gets this.
  if (!text || !run) {
    throw new InboxError(
      'no_draft',
      'The AI had nothing to suggest for this chat. Write the reply yourself.',
    );
  }
  return { id: run.id, text, sources: answer.sources, notSure: answer.decision.not_sure };
}
