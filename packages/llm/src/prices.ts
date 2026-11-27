import type { LlmUsage } from './types.js';

/**
 * US dollars per million tokens. Checked 24 Nov 2026 against public price trackers; confirm at
 * https://openai.com/api/pricing before relying on a figure. Where the cached-input price
 * wasn't published, it is the full input price (it never undercounts). Phase 4 moves prices
 * into a dated `llm_prices` table.
 */
const PRICES: Record<string, { input: number; cachedInput: number; output: number }> = {
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2.0 },
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.75, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.2, output: 1.25 },
  // Anthropic, through OpenRouter (checked 28 Nov 2026). Prompts over 100K tokens cost five times
  // as much; Replyo's prompts stay far below that.
  'claude-haiku-5.5': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  // Embeddings: input only.
  'text-embedding-3-small': { input: 0.02, cachedInput: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, cachedInput: 0.13, output: 0 },
};

/**
 * "gpt-5-mini-2025-08-07" → "gpt-5-mini": snapshots cost the same as their family. OpenRouter
 * names models after their maker ("openai/gpt-5-mini", "anthropic/claude-haiku-5.5") and passes
 * the maker's prices through, so the prefix is dropped too.
 */
function priceFor(model: string) {
  const name = model.replace(/^(mock|openai|anthropic)\//, '');
  if (PRICES[name]) return PRICES[name];
  const family = Object.keys(PRICES)
    .filter((key) => name.startsWith(`${key}-`))
    .sort((a, b) => b.length - a.length)[0];
  return family ? PRICES[family] : undefined;
}

/** Whether calls to `model` get a real price (the worker warns at start when they won't). */
export const isPriced = (model: string) => priceFor(model) !== undefined;

/**
 * For daily budgets only: a call to a model missing from the table counts at this price —
 * deliberately above every model in it — so the budget still stops a bot whose calls can't be
 * priced, erring towards stopping early. The call's own cost stays unknown (NULL), and the
 * Costs page keeps showing it as unpriced.
 */
export const BUDGET_FALLBACK_PRICE = { input: 2.5, cachedInput: 2.5, output: 15 } as const;

/**
 * Cost in millionths of a dollar (integers, D-021: money is never a float in the database).
 * Reasoning tokens are billed as output tokens and already counted in `outputTokens`.
 * `undefined` for a model we have no price for.
 */
export function costMicroUsd(model: string, usage: LlmUsage): number | undefined {
  const price = priceFor(model);
  if (!price) return undefined;
  const uncached = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  return Math.round(
    uncached * price.input +
      usage.cachedInputTokens * price.cachedInput +
      usage.outputTokens * price.output,
  );
}
