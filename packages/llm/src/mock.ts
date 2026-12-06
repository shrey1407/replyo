import { LlmError, type LlmErrorKind } from './errors.js';
import type {
  EmbedRequest,
  EmbedResult,
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResult,
} from './types.js';

/**
 * A stand-in LLM for tests and for running Replyo without an API key. Deterministic, free,
 * and honest about being fake: its replies start with "(mock AI)".
 */

/**
 * What a responder returns: the JSON answer, or `{ toolCalls: [...] }` to ask for tools (only
 * honoured when the request offers tools).
 */
export type MockResponder = (request: LlmRequest) => unknown;

/** A tool call a responder asks for; the mock adds the call ID and JSON-encodes the arguments. */
export interface MockToolCall {
  name: string;
  /** An object (encoded for you) or raw text (sent as is: tests use it for broken JSON). */
  arguments: Record<string, unknown> | string;
}

const isToolCallsAnswer = (value: unknown): value is { toolCalls: MockToolCall[] } =>
  typeof value === 'object' &&
  value !== null &&
  Array.isArray((value as { toolCalls?: unknown }).toolCalls);

export interface MockLlmOptions {
  respond?: MockResponder;
  latencyMs?: number;
}

const SKIP_WORDS =
  /^(?:(?:ok|okay|k|thanks|thank you|thx|ty|shukriya|dhanyavaad|👍|🙏|👌|😊)[\s.!]*)+$/iu;
const HUMAN_WORDS = /\b(human|person|agent|real person|insaan|aadmi|baat karni)\b/i;
const GREETING = /^(?:hi+|hello|hey|namaste|namaskar|good (?:morning|afternoon|evening))\b/i;
const DEVANAGARI = /[ऀ-ॿ]/;
/** Angry words, in English and Hinglish; or shouting (case matters there). */
const ANGRY =
  /\b(?:worst|pathetic|useless|fraud|cheat(?:ers?)?|scam|disgusting|furious|fed up|bakwas|bekaar|ghatiya|chor)\b|!!!/i;
const SHOUTING = /\b[A-Z]{4,}(?:\s+[A-Z]{2,}){2,}\b/;
/** Someone may be in danger right now (D-120), in English, Hinglish and Hindi. */
const EMERGENCY =
  /\b(?:fainted|fainting|unconscious|(?:won'?t|isn'?t|not) waking up|not breathing|can'?t breathe|chest pain|heart attack|seizure|overdose|poisoned|bleeding (?:heavily|a lot)|heavy bleeding|suicide|kill (?:my|him|her)self|behosh)\b|बेहोश|सांस नहीं|आत्महत्या/i;
/** Words too common to say what a question is about. */
const STOP_WORDS = new Set(
  (
    'the a an and or of to in on for at by is are was be do does did can could will would ' +
    'what when where which who how why your you i me my we our it this that there with from ' +
    'have has any about tell please kya hai hain ka ki ke ko se me mein kaise kab kahan aur ' +
    'much many long take get got give need want know like also just some more'
  ).split(' '),
);

/** Lower-case content words, with a plural "s" dropped ("kurtas" → "kurta"). */
const contentWords = (text: string) =>
  (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));

/** The REFERENCE pieces core put in the prompt: `[K1] title` lines, each followed by its text. */
function referenceBlocks(system: string): { label: string; text: string }[] | undefined {
  const start = system.indexOf('\nREFERENCE');
  if (start < 0) return undefined;
  const body = system.slice(start).split('"""')[1] ?? '';
  return body
    .split(/\n(?=\[K\d+\])/)
    .map((block) => block.trim())
    .filter((block) => /^\[K\d+\]/.test(block))
    .map((block) => ({
      label: /^\[(K\d+)\]/.exec(block)![1]!,
      text: block.split('\n').slice(1).join('\n').trim(),
    }));
}

/** The understand step (D-012): no translation, so the search query is the message itself. */
function mockUnderstand(last: string): Record<string, unknown> {
  const lastLine = last.split('\n').at(-1)?.trim() ?? '';
  const words = contentWords(last);
  const intent = SKIP_WORDS.test(lastLine)
    ? 'thanks'
    : HUMAN_WORDS.test(last)
      ? 'human_request'
      : GREETING.test(lastLine) && words.length <= 1
        ? 'greeting'
        : 'question';
  return {
    language: DEVANAGARI.test(last) ? 'hi' : 'en',
    intent,
    wants_human: intent === 'human_request',
    search_query_en: intent === 'question' ? last.replace(/\s+/g, ' ').slice(0, 300) : '',
    topic: words.slice(0, 3).join(' ') || 'other',
    angry: ANGRY.test(last) || SHOUTING.test(last),
    emergency: EMERGENCY.test(last),
  };
}

/**
 * Answers with the one or two REFERENCE sentences that share the most words with the question,
 * so retrieval can be tried for free; says it isn't sure when none share any.
 */
function mockAnswer(last: string, blocks: { label: string; text: string }[]) {
  const wanted = new Set(contentWords(last));
  let best:
    { label: string; sentences: { text: string; score: number }[]; top: number } | undefined;
  for (const block of blocks) {
    const sentences = block.text
      // Sentences end at ".", "!", "?" or "।", but not after "Dr." or "Rs.".
      .split(/(?<!\b(?:Dr|Mr|Mrs|Ms|St|No|Rs|vs|etc))(?<=[.!?।])\s+|\n+/)
      .map((text) => text.replace(/^[#*\-\s]+/, '').trim())
      .filter(Boolean)
      .map((text) => ({ text, score: contentWords(text).filter((w) => wanted.has(w)).length }));
    const top = Math.max(0, ...sentences.map((s) => s.score));
    if (top > (best?.top ?? 0)) best = { label: block.label, sentences, top };
  }
  if (!best) {
    const reply = DEVANAGARI.test(last)
      ? '(mock AI) मुझे इसके बारे में पक्का नहीं पता।'
      : "(mock AI) I'm not sure about that: it isn't in what I've been taught.";
    return { reply, no_reply: false, needs_human: false, not_sure: true, sources: [] };
  }
  const chosen = [...best.sentences]
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
  const inOrder = best.sentences.filter((s) => chosen.includes(s)).map((s) => s.text);
  return {
    reply: `(mock AI) ${inOrder.join(' ')}`.slice(0, 1_000),
    no_reply: false,
    needs_human: false,
    not_sure: false,
    sources: [best.label],
  };
}

/** The person's latest turn: tool calls and their results come after it. */
function lastUserIndex(messages: LlmMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]!.role === 'user') return i;
  return -1;
}

/** Card labels the core writes for a shared contact ("[contact card]"). */
const CONTACT_CARD = /^\[(?:contact card|shared contact)\]/i;
const ORDER_NUMBER =
  /(?:\border\b|\bord\b|#)\s*(?:no\.?|number|num|id)?\s*[:#-]?\s*([A-Za-z]{0,4}-?\d{3,12})\b/i;
/** "where is my order?", "mera order kab aayega?", "track my parcel" — not "cash on delivery?". */
const MY_ORDER =
  /\b(?:my|mera|meri|mere)\s+(?:orders?|parcel|package|shipment)\b|\b(?:where(?:'s| is)?|track|status of)\s+(?:my\s+)?(?:order|parcel|package)\b/i;
const PINCODE = /\b([1-9]\d{5})\b/;
const DELIVERY_WORDS = /\b(?:deliver(?:y|ies)?|pin ?code|ship(?:ping)?|courier)\b/i;
const HOURS_WORDS =
  /\b(?:open|opening|close[sd]?|closing|hours|timings?|kab khul\w*|khula|band hai)\b/i;
const TICKET_WORDS =
  /\b(?:ticket|complaint|complain|damaged|broken|defective|wrong item|refund|replace(?:ment)?)\b/i;
const PRODUCT_WORDS =
  /\b(?:price|prices|cost|costs|rate|how much|kitne|kitna|under|below|cheaper|do you (?:have|sell)|in stock|available|buy)\b/i;
const PRICE_LIMIT = /(?:under|below|less than|upto|up to|within)\s*(?:₹|rs\.?|inr)?\s*([\d,]+)/i;
const LEAD_WORDS =
  /\b(?:interested|enrol+|join|admission|call me|call back|callback|sign me up|book a (?:demo|call)|demo class)\b/i;
/** A phone number (10–14 digits, spaces or dashes between) or an email. */
const CONTACT_DETAILS = /\+?\d(?:[\s-]?\d){9,13}|[^\s@]+@[^\s@]+\.\w{2,}/;
/** Bookings (core/bookings/chat.ts): asking for a time, picking "S3", saying yes, cancelling. */
const BOOKING_WORDS = /\b(?:book|booking|slots?|appointment|reserve|reservation|free times?)\b|बुक/i;
const SLOT_LABEL = /^\s*(S\d{1,3})\s*[.!]?\s*$/i;
const YES = /^\s*(?:yes|yep|yeah|haan|ha|han|confirm|ok)\b|^\s*हाँ/i;
const REFERENCE = /\bBK-[2-9A-HJ-NP-Z]{4}\b/i;

/**
 * The mock's idea of which tool helps, by simple word rules: an order number → its status;
 * "where's my order?" → recent orders; "are you open?" → store hours; and so on. Only tools
 * the request offers are ever called.
 */
function mockToolCalls(request: LlmRequest): MockToolCall[] | undefined {
  const offered = new Set((request.tools ?? []).map((tool) => tool.name));
  const users = request.messages.filter((m) => m.role === 'user').map((m) => m.content.trim());
  let text = users.at(-1) ?? '';
  // "where's my order?" → share the phone → the card: the question was the turn before.
  if (CONTACT_CARD.test(text)) text = `${users.at(-2) ?? ''}\n${text}`;
  const call = (name: string, args: Record<string, unknown>) =>
    offered.has(name) ? [{ name, arguments: args }] : undefined;

  // Bookings: the prompt says what today is ("It is now … (2026-11-29) …").
  const latest = users.at(-1) ?? '';
  const label = SLOT_LABEL.exec(latest)?.[1];
  if (label) {
    const found = call('hold_booking_slot', { slot: label.toUpperCase() });
    if (found) return found;
  }
  if (/\bcancel\b/i.test(latest) && offered.has('cancel_my_booking')) {
    const reference = REFERENCE.exec(latest)?.[0];
    return reference
      ? call('cancel_my_booking', { reference: reference.toUpperCase() })
      : call('list_my_bookings', {});
  }
  if (YES.test(latest)) {
    const said = request.messages
      .filter((m) => m.role === 'assistant')
      .map((m) => m.content)
      .join('\n');
    // A yes to "cancelling now keeps the advance" (bookings' advances): cancel it after all.
    const lastSaid = request.messages.filter((m) => m.role === 'assistant').at(-1)?.content ?? '';
    const keepsAdvance = /YES to cancel|रद्द करने के लिए YES/.test(lastSaid)
      ? REFERENCE.exec(lastSaid)?.[0]
      : undefined;
    const cancelled = keepsAdvance
      ? call('cancel_my_booking', { reference: keepsAdvance.toUpperCase() })
      : undefined;
    if (cancelled) return cancelled;
    const held = [...said.matchAll(/Ref: (BK-[2-9A-HJ-NP-Z]{4})/g)].at(-1)?.[1];
    const found = held ? call('confirm_booking', { reference: held }) : undefined;
    if (found) return found;
  }
  const today = /\((\d{4}-\d{2}-\d{2})\)/.exec(request.system)?.[1];
  if (today && BOOKING_WORDS.test(latest)) {
    const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000);
    const part = /\bmorning\b|subah|सुबह/i.test(latest)
      ? 'morning'
      : /\bafternoon\b|dopahar|दोपहर/i.test(latest)
        ? 'afternoon'
        : /\bevening\b|\btonight\b|shaam|शाम/i.test(latest)
          ? 'evening'
          : undefined;
    const found = call('find_booking_slots', {
      date_from: /\b(?:tomorrow|kal)\b|कल/i.test(latest)
        ? tomorrow.toISOString().slice(0, 10)
        : today,
      ...(part ? { time_of_day: part } : {}),
    });
    if (found) return found;
  }

  const number = ORDER_NUMBER.exec(text)?.[1];
  if (number && /\d{3}/.test(number)) {
    const found = call('get_order_status', { order_number: number });
    if (found) return found;
  }
  const pincode = PINCODE.exec(text)?.[1];
  if (pincode && DELIVERY_WORDS.test(text)) {
    const found = call('check_delivery_pincode', { pincode });
    if (found) return found;
  }
  if (MY_ORDER.test(text)) {
    const found = call('list_my_recent_orders', {});
    if (found) return found;
  }
  if (HOURS_WORDS.test(text)) {
    const found = call('get_store_hours', {});
    if (found) return found;
  }
  if (TICKET_WORDS.test(text)) {
    const found = call('create_support_ticket', {
      summary: text.replace(/\s+/g, ' ').slice(0, 200),
      category: /refund/i.test(text)
        ? 'refund'
        : /damaged|broken|defective/i.test(text)
          ? 'product'
          : 'other',
      priority: 'normal',
    });
    if (found) return found;
  }
  if (LEAD_WORDS.test(text) || (offered.has('capture_lead') && CONTACT_DETAILS.test(text))) {
    const interest = contentWords(text).slice(0, 6).join(' ') || 'enquiry';
    // Saving: the details are read from the person's own words by Replyo, never passed here.
    const found = call(
      'capture_lead',
      CONTACT_DETAILS.test(users.at(-1) ?? '') ? { step: 'save' } : { step: 'ask', interest },
    );
    if (found) return found;
  }
  if (PRODUCT_WORDS.test(text)) {
    const limit = PRICE_LIMIT.exec(text)?.[1]?.replace(/,/g, '');
    const query = contentWords(text.replace(PRICE_LIMIT, ' '))
      .filter((w) => !/^(?:price|cost|rate|kitne|kitna|available|stock|buy|cheaper)$/.test(w))
      .slice(0, 6)
      .join(' ');
    const found = call('search_products', {
      query: query || text.slice(0, 100),
      ...(limit ? { max_price: Number(limit) } : {}),
    });
    if (found) return found;
  }
  return undefined;
}

/** A tool's JSON result, flattened to "key: value" text for the mock's reply. */
function describeResult(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value
      .map((item) => describeResult(item, depth + 1))
      .filter(Boolean)
      .join('; ');
  }
  if (typeof value === 'object') {
    if (depth > 3) return '';
    return Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => {
        const text = describeResult(item, depth + 1);
        if (!text) return '';
        return typeof item === 'object' ? `${key}: (${text})` : `${key}: ${text}`;
      })
      .filter(Boolean)
      .join(', ');
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** After tools ran: say what they returned, plainly (the mock can't phrase anything). */
function mockToolAnswer(results: string[]): Record<string, unknown> {
  const parts = results.map((raw) => {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return raw;
    }
    const error = (value as { error?: unknown } | null)?.error;
    if (error) return "Sorry, I can't check that right now.";
    return describeResult(value);
  });
  return {
    reply: `(mock AI) ${parts.filter(Boolean).join(' | ')}`.slice(0, 1_200),
    no_reply: false,
    needs_human: false,
    not_sure: false,
    sources: [],
  };
}

/**
 * Answers the schemas core uses: `understand` (D-012), and the reply (`reply`, `no_reply`,
 * `needs_human`, `emergency`, `not_sure`, `sources`): skips "ok" and "thanks", flags "my father
 * fainted" as an emergency, hands "talk to a person"
 * over, asks for a tool when one helps (and then reports what it returned), answers from
 * REFERENCE when the prompt has it, and otherwise echoes the question.
 */
export function defaultMockReply(request: LlmRequest): Record<string, unknown> {
  const userAt = lastUserIndex(request.messages);
  const last = userAt >= 0 ? request.messages[userAt]!.content.trim() : '';
  if (request.output.name === 'understand') return mockUnderstand(last);
  if (request.output.name === 'handoff_summary') {
    return { summary: `(mock AI) The customer wrote: ${last.replace(/\s+/g, ' ').slice(0, 200)}` };
  }
  if (request.output.name === 'assistant') return mockAssistant(request, userAt, last);
  const lastLine = last.split('\n').at(-1)?.trim() ?? '';
  const nothing = { not_sure: false, sources: [] };
  if (SKIP_WORDS.test(lastLine))
    return { reply: '', no_reply: true, needs_human: false, ...nothing };
  // Like a real model: flag it, write nothing; core sends its own 112 line (D-120).
  if (EMERGENCY.test(last)) {
    return { reply: '', no_reply: false, needs_human: false, ...nothing, emergency: true };
  }
  if (HUMAN_WORDS.test(last)) return { reply: '', no_reply: false, needs_human: true, ...nothing };
  const after = request.messages.slice(userAt + 1);
  const results = after.flatMap((m) => (m.role === 'tool' ? [m.content] : []));
  if (results.length > 0) return mockToolAnswer(results);
  if (request.tools?.length && request.toolChoice !== 'none') {
    const toolCalls = mockToolCalls(request);
    if (toolCalls) return { toolCalls };
  }
  const blocks = referenceBlocks(request.system);
  if (blocks) return mockAnswer(last, blocks);
  const quoted = last.length > 120 ? `${last.slice(0, 117)}…` : last;
  const reply = DEVANAGARI.test(last)
    ? `(mock AI) आपका संदेश मिला: "${quoted}". असली जवाब LLM key सेट होने पर आएँगे।`
    : `(mock AI) Got it: "${quoted}". Real answers arrive once an LLM key is set.`;
  return { reply, no_reply: false, needs_human: false, ...nothing };
}

const PAGE_WORDS: [RegExp, string][] = [
  [/\binsights?\b/i, 'insights'],
  [/\bcosts?\b|\bspend/i, 'costs'],
  [/\binbox\b/i, 'inbox'],
  [/\bconversations?\b|\bchats\b/i, 'conversations'],
  [/\bleads?\b/i, 'leads'],
  [/\bbilling\b|\bplans?\b/i, 'billing'],
  [/\bteam\b|\binvite/i, 'team'],
  [/\bhelp\b|\bguide\b/i, 'help'],
];

/**
 * The in-app assistant's stand-in (D-117): enough to drive its loop in tests and keyless demos.
 * "Create a Q&A bot called Bakery Help" asks for create_bot; "put it live" asks for
 * set_bot_status; "rename it to Bakery Desk" asks for rename_bot; "open insights" (and the
 * other pages) asks for open_page; once tools have answered it says how it went.
 */
function mockAssistant(request: LlmRequest, userAt: number, last: string): Record<string, unknown> {
  const results = request.messages
    .slice(userAt + 1)
    .flatMap((m) => (m.role === 'tool' ? [m.content] : []));
  if (results.length > 0) {
    const all = results.join(' ');
    const reply = all.includes('"error"')
      ? "(mock AI) That didn't work: see above."
      : all.includes('"declined"')
        ? '(mock AI) Okay, I left it as it is.'
        : '(mock AI) Done. Anything else?';
    return { reply };
  }
  const offers = (name: string) =>
    request.toolChoice !== 'none' && (request.tools ?? []).some((t) => t.name === name);
  // "It": the bot on the page, else the first one listed.
  const botId =
    /They are on the page: \/bots\/([0-9a-f-]{36})/.exec(request.system)?.[1] ??
    /\(bot_id ([0-9a-f-]{36});/.exec(request.system)?.[1];
  if (
    botId &&
    /\blive\b/i.test(last) &&
    /\b(?:go|put|make|set)\b/i.test(last) &&
    offers('set_bot_status')
  ) {
    return {
      toolCalls: [{ name: 'set_bot_status', arguments: { bot_id: botId, status: 'live' } }],
    };
  }
  // "Rename it to Tea Corner Kolkata".
  const renamed = /\brename\b.*?\bto\s+["“]?([^"”\n]{1,80}?)["”]?\s*$/i.exec(last)?.[1]?.trim();
  if (botId && renamed && offers('rename_bot')) {
    return { toolCalls: [{ name: 'rename_bot', arguments: { bot_id: botId, name: renamed } }] };
  }
  if (/\b(?:create|make|new|build)\b.*\bbot\b/i.test(last) && offers('create_bot')) {
    const named = /\b(?:called|named)\s+["“]?([^"”\n]{1,80}?)["”]?\s*$/i.exec(last)?.[1]?.trim();
    const type = /\b(?:customer care|support)\b/i.test(last)
      ? 'support'
      : /\blead/i.test(last)
        ? 'leads'
        : 'qa';
    return {
      toolCalls: [{ name: 'create_bot', arguments: { name: named || 'My bot', type } }],
    };
  }
  const page = PAGE_WORDS.find(([words]) => words.test(last))?.[1];
  if (page && /\b(?:open|show|go|take)\b/i.test(last) && offers('open_page')) {
    return { toolCalls: [{ name: 'open_page', arguments: { page } }] };
  }
  return {
    reply:
      '(mock AI) I can make a bot, add content, rename it, put it live or open a page. Real answers arrive once an LLM key is set.',
  };
}

/** FNV-1a: a small, stable 32-bit hash. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A free, deterministic stand-in for an embedding model ("feature hashing"): each word, and
 * each pair of neighbouring words, adds ±1 to a few dimensions. Texts that share words point
 * the same way, so search behaves sensibly in tests and keyless demos — by words, not meaning.
 */
export function mockEmbedding(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  // Content words only: "do" and "take" would make every question look alike.
  const words = contentWords(text.normalize('NFKC'));
  const features = [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)];
  for (const feature of features) {
    const hash = fnv1a(feature);
    vector[hash % dimensions]! += (hash & 0x80000000) === 0 ? 1 : -1;
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((v) => v / norm);
}

export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock';
  /** Mock vectors only compare with mock vectors: switching to a real model re-embeds. */
  embeddingModelId(model: string): string {
    return `mock/${model}`;
  }
  /** Every request received, for assertions (tests check what reached "the LLM"). */
  readonly requests: LlmRequest[] = [];
  private readonly failures: LlmErrorKind[] = [];

  constructor(private readonly options: MockLlmOptions = {}) {}

  /** The next `times` calls fail with this kind of error. */
  failNext(kind: LlmErrorKind, times = 1): void {
    for (let i = 0; i < times; i += 1) this.failures.push(kind);
  }

  /** Every embedding request, for assertions. */
  readonly embedRequests: EmbedRequest[] = [];

  embed(request: EmbedRequest): Promise<EmbedResult> {
    this.embedRequests.push(request);
    const failure = this.failures.shift();
    if (failure) return Promise.reject(new LlmError(failure, `mock LLM failure: ${failure}`));
    return Promise.resolve({
      vectors: request.input.map((text) => mockEmbedding(text, request.dimensions)),
      model: this.embeddingModelId(request.model),
      latencyMs: 0,
      usage: { inputTokens: request.input.reduce((n, t) => n + Math.ceil(t.length / 4), 0) },
    });
  }

  async complete(request: LlmRequest): Promise<LlmResult> {
    this.requests.push(request);
    const started = Date.now();
    if (this.options.latencyMs) {
      await new Promise((resolve) => setTimeout(resolve, this.options.latencyMs));
    }
    const failure = this.failures.shift();
    if (failure) throw new LlmError(failure, `mock LLM failure: ${failure}`);

    const answer = (this.options.respond ?? defaultMockReply)(request);
    const inputChars =
      request.system.length + request.messages.reduce((n, m) => n + m.content.length, 0);
    const result = {
      model: `mock/${request.model}`,
      latencyMs: Date.now() - started,
      usage: {
        // Roughly 4 characters per token, so costs and limits behave plausibly in tests.
        inputTokens: Math.ceil(inputChars / 4),
        cachedInputTokens: 0,
        outputTokens: Math.ceil(JSON.stringify(answer ?? null).length / 4),
        reasoningTokens: 0,
      },
    };
    if (isToolCallsAnswer(answer) && request.tools?.length) {
      return {
        ...result,
        json: undefined,
        toolCalls: answer.toolCalls.map((call) => ({
          id: `call_${(this.nextCallId += 1)}`,
          name: call.name,
          arguments:
            typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
        })),
      };
    }
    return { ...result, json: answer };
  }

  private nextCallId = 0;
}
