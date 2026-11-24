import { schema, withTenant, type Db, type TenantTx } from '@replyo/db';
import { and, count, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import type { PromptMessage } from '../ai/prompt.js';
import { maskString } from '@replyo/observability';
import * as texts from '../texts.js';
import { addDays, dayOf, DAYS, formatMinutes, openState, wallClock } from './hours.js';
import { getSkillSettings, type SkillSettings } from './settings.js';

const { conversations, handoffs, messages, toolCalls } = schema;

/**
 * Handing a chat to a person (ARCHITECTURE §5, D-017): the triggers, decided by code from what
 * happened (D-086), and the handover itself — the chat switches to human mode, the handoff is
 * recorded with its reason, and the message knows the business hours. Only bots with the
 * handoff skill hand over (D-050).
 */

export type HandoffReason = schema.HandoffReason;

/** Words too common to tell two questions apart. */
const STOP = new Set(
  (
    'the a an and or of to in on for at by is are was be do does did can could will would what ' +
    'when where which who how why you your i me my we our it this that there with from have has ' +
    'any about please pls plz hi hello hey ok okay kya hai hain ka ki ke ko se me mein mera meri ' +
    'mere aap ap kab kaise kahan aur bhi to na nahi'
  ).split(' '),
);

const contentWords = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)),
  );

/** Two messages ask the same thing: most of their words are shared (Jaccard ≥ 0.6). */
export function sameQuestion(a: string, b: string): boolean {
  const x = contentWords(a);
  const y = contentWords(b);
  if (x.size === 0 || y.size === 0) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / (x.size + y.size - shared) >= 0.6;
}

/**
 * The same question three times (EC-D18): the latest burst, and the person's two messages
 * before it. The AI isn't helping, so a person takes over without another AI call.
 */
export function askedThreeTimes(history: PromptMessage[], latest: PromptMessage[]): boolean {
  const now = latest
    .map((m) => m.text ?? '')
    .join(' ')
    .trim();
  const before = history
    .filter((m) => m.from === 'customer' && m.text)
    .slice(-2)
    .map((m) => m.text!);
  return before.length === 2 && before.every((text) => sameQuestion(now, text));
}

/** Tools failed twice in this chat in the last 30 minutes (this turn included). */
export async function toolsKeepFailing(tx: TenantTx, conversationId: string): Promise<boolean> {
  const [row] = await tx
    .select({ n: count() })
    .from(toolCalls)
    .where(
      and(
        eq(toolCalls.conversationId, conversationId),
        inArray(toolCalls.outcome, ['error', 'timeout']),
        gte(toolCalls.createdAt, sql`now() - interval '30 minutes'`),
      ),
    );
  return (row?.n ?? 0) >= 2;
}

/** The AI's previous reply in this chat said it wasn't sure. */
export async function unsureLastTime(tx: TenantTx, conversationId: string): Promise<boolean> {
  const [last] = await tx
    .select({ payload: messages.payload })
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.author, 'ai')))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(1);
  return last?.payload.not_sure === true;
}

/** The handover message: knows whether the team is in, and when it's back (EC-G03). */
export function handoffMessage(
  lang: texts.Lang,
  business: string,
  settings: SkillSettings,
  now = new Date(),
): string {
  if (!settings.hours) return texts.handoffText(lang, business);
  const state = openState(settings.hours, now, settings.timezone);
  if (state.open) return texts.handoffOpen(lang, business);
  if (!state.nextOpening) return texts.handoffText(lang, business);
  const today = wallClock(now, settings.timezone).date;
  const offset = [0, 1].find((d) => addDays(today, d) === state.nextOpening!.date) ?? 2;
  const weekday = DAYS.indexOf(dayOf(state.nextOpening.date));
  return texts.handoffClosed(
    lang,
    business,
    texts.whenBack(lang, offset, weekday, formatMinutes(state.nextOpening.minutes)),
  );
}

export interface StartHandoffInput {
  tenantId: string;
  botId: string;
  conversationId: string;
  reason: HandoffReason;
  /** The AI's own words on why (handoff_to_human). */
  note?: string;
  lang: texts.Lang;
  business: string;
  now?: Date;
}

/**
 * Switches the chat to a person and records why — once per open handoff — then returns the
 * message to send. Runs inside the caller's transaction, at the last moment (D-017).
 */
export async function startHandoff(tx: TenantTx, input: StartHandoffInput): Promise<string> {
  await tx
    .update(conversations)
    .set({ mode: 'human' })
    .where(eq(conversations.id, input.conversationId));
  await tx
    .insert(handoffs)
    .values({
      tenantId: input.tenantId,
      botId: input.botId,
      conversationId: input.conversationId,
      reason: input.reason,
      ...(input.note ? { note: maskString(input.note).slice(0, 200) } : {}),
    })
    // An open handoff already: the first reason stands.
    .onConflictDoNothing();
  const settings = await getSkillSettings(tx, input.botId);
  return handoffMessage(input.lang, input.business, settings, input.now);
}

/** A bot's open handoffs, oldest first (the command line, until the team inbox). */
export function listOpenHandoffs(db: Db, tenantId: string, botId: string) {
  return withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(handoffs)
      .where(and(eq(handoffs.botId, botId), isNull(handoffs.endedAt)))
      .orderBy(handoffs.createdAt)
      .limit(100),
  );
}
