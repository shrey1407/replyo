import { schema, type TenantTx } from '@replyo/db';
import { isUuid } from '@replyo/shared';
import { and, eq, sql } from 'drizzle-orm';

const { llmRuns, messages } = schema;

/**
 * How much a person changed an AI draft before sending it (the inbox's AI drafts, ai-draft.ts):
 * 0 when it went out as the AI wrote it, 1 when nothing of it was kept. Worked out here, on the
 * server, from the draft and the reply, and kept on the reply as that number alone: the draft's
 * text is never stored anywhere.
 *
 * The measure is the edit distance between the two texts (the fewest characters added, removed
 * or replaced to turn one into the other) as a share of the longer one. Runs of spaces and line
 * breaks count as one space, so tidying up isn't a change. What both texts start and end with
 * costs nothing to compare, so the usual edit — a word changed, a sentence added — is measured
 * exactly and quickly; only the middle that differs is compared character by character, at most
 * EDIT_COMPARE_MAX characters of each side, and anything past that counts as changed (a long
 * rewrite is a rewrite). That keeps the work on one request small: 1,500 × 1,500 steps at most.
 */
export const EDIT_COMPARE_MAX = 1_500;

/** Characters as people see them (an emoji is one), with spacing tidied. */
const charsOf = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim());

/** Levenshtein distance, one row at a time. */
function editDistance(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = new Uint32Array(b.length + 1);
  let current = new Uint32Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const replace = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, replace);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length]!;
}

/** From 0 (the draft as written) to 1 (nothing kept), rounded to three places. */
export function changeRatio(draft: string, sent: string): number {
  const a = charsOf(draft);
  const b = charsOf(sent);
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 0;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const middleA = a.slice(start, endA);
  const middleB = b.slice(start, endB);
  const longer = Math.max(middleA.length, middleB.length);
  const distance =
    longer <= EDIT_COMPARE_MAX
      ? editDistance(middleA, middleB)
      : // Never less than the true distance: the part past the cap is counted as all changed.
        editDistance(middleA.slice(0, EDIT_COMPARE_MAX), middleB.slice(0, EDIT_COMPARE_MAX)) +
        (longer - EDIT_COMPARE_MAX);
  return Math.round(Math.min(1, distance / longest) * 1_000) / 1_000;
}

/**
 * What a reply keeps about the AI draft it started from: the draft's ID and how much was
 * changed. Only for a draft the AI wrote for this chat (its `llm_runs` row), and only once:
 * a made-up ID, another chat's draft or one already sent keeps nothing, and the reply goes out
 * all the same — a statistic never stops a reply. Called inside the reply's transaction, after
 * the chat's row is locked, so two replies can't both use one draft.
 */
export async function draftEdit(
  tx: TenantTx,
  conversationId: string,
  draft: { id: string; text: string },
  sent: string,
): Promise<{ id: string; changed: number } | undefined> {
  if (!isUuid(draft.id)) return undefined;
  const [run] = await tx
    .select({ id: llmRuns.id })
    .from(llmRuns)
    .where(
      and(
        eq(llmRuns.id, draft.id),
        eq(llmRuns.conversationId, conversationId),
        eq(llmRuns.purpose, 'draft'),
      ),
    );
  if (!run) return undefined;
  const [used] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        sql`${messages.payload} -> 'ai_draft' ->> 'id' = ${draft.id}`,
      ),
    )
    .limit(1);
  if (used) return undefined;
  return { id: draft.id, changed: changeRatio(draft.text, sent) };
}
