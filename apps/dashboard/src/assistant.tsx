import './styles/assistant.css';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ArrowUp, Check, CircleAlert, RotateCcw, Sparkles, Square, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { del, get, messageOf, patch, post } from './api';
import { useCan } from './session';
import type { ApiKey, Bot, BotSummary, Source, WebView } from './types';
import { CopyButton } from './ui';

/**
 * The in-app assistant (D-117). Someone types "make a Q&A bot for my bakery"; the api asks the
 * AI, which answers in words or with actions (tool calls). The actions run here, in the browser,
 * through the same API calls the dashboard's buttons make, with the person's own session: every
 * permission, plan limit, audit entry and live update is what a click would meet. Putting a bot
 * live, pausing it or deleting it waits for the person to say yes. Each action moves the page to where it
 * happened, so the person sees it done and learns where things are.
 */

interface WireCall {
  id: string;
  name: string;
  arguments: string;
}

/** The conversation as the api and the AI see it. */
type Wire =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: WireCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

interface ProposedCall extends WireCall {
  args?: Record<string, unknown>;
  error?: string;
  confirm?: boolean;
}

type TurnAnswer =
  { reply: string; secretRemoved: boolean } | { toolCalls: ProposedCall[]; secretRemoved: boolean };

/** The conversation as the person sees it. */
type Entry =
  | { id: number; kind: 'user' | 'assistant' | 'notice'; text: string }
  | { id: number; kind: 'done'; ok: boolean; text: string; to?: string; code?: string }
  | { id: number; kind: 'confirm'; text: string; yes: string; danger?: boolean; answer?: boolean };
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
type NewEntry = WithoutId<Entry>;

/** The api's six tool rounds, then its words. */
const MAX_ROUNDS = 7;
/** The api's own limits on what it accepts (routes/assistant.ts). */
const LIMITS = { history: 40, calls: 8, user: 4_000, assistant: 4_000, tool: 7_900, name: 80 };

/**
 * Tokens and keys belong in their forms, never in a chat with an AI: the same patterns the api
 * cuts out (Telegram tokens, AI keys, Replyo secret keys, Meta tokens, Razorpay keys).
 */
const SECRET_LIKE: readonly RegExp[] = [
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/,
  /\bsk-(?:or-v1-|proj-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:sk|idsec|whsec)_[A-Za-z0-9_-]{16,}\b/,
  /\bEAA[A-Za-z0-9]{40,}\b/,
  /\brzp_(?:test|live)_[A-Za-z0-9]{8,}\b/,
];
export const looksSecret = (text: string) => SECRET_LIKE.some((pattern) => pattern.test(text));

const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
export const ASSISTANT_SHORTCUT = MAC ? '⌘K' : 'Ctrl K';

const PAGE_PATHS: Record<string, string> = {
  bots: '/',
  new_bot: '/bots/new',
  inbox: '/inbox',
  conversations: '/conversations',
  leads: '/leads',
  insights: '/insights',
  costs: '/costs',
  team: '/team',
  billing: '/billing',
  audit: '/audit',
  account: '/account',
  help: '/help',
};
/** A bot's pages, and the part of the page to point at. */
const BOT_PAGES: Record<string, { tail: string; focus?: string }> = {
  bot_content: { tail: '' },
  bot_settings: { tail: '/settings' },
  bot_publish: { tail: '/publish' },
  bot_website: { tail: '/publish', focus: 'website-steps' },
  bot_telegram: { tail: '/publish', focus: 'telegram-card' },
  bot_gaps: { tail: '/gaps' },
};
const PAGE_LABELS: Record<string, string> = {
  bots: 'your bots',
  new_bot: 'New bot',
  bot_content: 'Content',
  bot_settings: 'Settings',
  bot_publish: 'Publish',
  bot_website: 'the website steps',
  bot_telegram: 'Telegram',
  bot_gaps: 'the Gap list',
  inbox: 'Inbox',
  conversations: 'Conversations',
  leads: 'Leads',
  insights: 'Insights',
  costs: 'Costs',
  team: 'Team',
  billing: 'Billing',
  audit: 'the Audit log',
  account: 'Account',
  help: 'Help',
};

const BOT_IN_PATH = /^\/bots\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const SUGGESTIONS = {
  builder: [
    'Make a Q&A bot for my shop',
    'How do I put the chat on my website?',
    'Connect my bot to Telegram',
    'What should I do next?',
  ],
  agent: ['Take me to the Inbox', 'How does a hand-over work?', 'What do Live and Paused mean?'],
};

interface Deps {
  queryClient: QueryClient;
  /** Move to a page, and point at a part of it. */
  go: (to: string, focus?: string) => void;
  /** The bot whose page the person is on, if any. */
  currentBotId: () => string | undefined;
}

interface Outcome {
  /** What the AI is told. */
  result: Record<string, unknown>;
  /** What the person is shown. */
  done?: { ok: boolean; text: string; to?: string; code?: string };
}

interface Tool {
  /** "Couldn't …": what failed, in the person's words. */
  failure: (args: Args, deps: Deps) => string;
  /** Ask first (the api marks these too). */
  confirm?: (args: Args, deps: Deps) => Ask | Promise<Ask>;
  run: (args: Args, deps: Deps) => Promise<Outcome>;
}
type Args = Record<string, unknown>;
/** A question for the person before an action; `danger` for one that can't be undone. */
interface Ask {
  text: string;
  yes: string;
  danger?: boolean;
}

const botsQuery = (queryClient: QueryClient) =>
  queryClient.fetchQuery({
    queryKey: ['bots'],
    queryFn: () => get<{ bots: BotSummary[] }>('/api/bots'),
  });

/** A bot as the page last listed it. */
const botOf = (deps: Deps, botId: unknown): BotSummary | undefined =>
  deps.queryClient.getQueryData<{ bots: BotSummary[] }>(['bots'])?.bots.find((b) => b.id === botId);

function nameOf(deps: Deps, botId: unknown): string {
  const name = botOf(deps, botId)?.name;
  return name ? `“${name}”` : 'the bot';
}

function refreshContent(deps: Deps, botId: string) {
  void deps.queryClient.invalidateQueries({ queryKey: ['sources', botId] });
  void deps.queryClient.invalidateQueries({ queryKey: ['faqs', botId] });
  return deps.queryClient.invalidateQueries({ queryKey: ['bots'] });
}

/** "myshop.com" → "https://myshop.com"; a path is dropped (only the site matters). */
function originOf(address: string): string {
  const trimmed = address.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    return new URL(withScheme).origin;
  } catch {
    throw new Error(`“${address}” isn't a website address. Try one like https://myshop.com.`);
  }
}

const id = (args: Args) => String(args.bot_id);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Each action the api may offer, run with the dashboard's own API calls. */
const TOOLS: Record<string, Tool> = {
  create_bot: {
    failure: (a) => `make the bot “${String(a.name)}”`,
    async run(a, deps) {
      const bot = await post<Bot>('/api/bots', { name: a.name, template: a.type });
      await deps.queryClient.invalidateQueries({ queryKey: ['bots'] });
      deps.go(`/bots/${bot.id}`);
      return {
        result: {
          ok: true,
          bot_id: bot.id,
          name: bot.name,
          type: bot.template,
          status: bot.status,
          next: 'Give it content to answer from.',
        },
        done: { ok: true, text: `Made the bot “${bot.name}”`, to: `/bots/${bot.id}` },
      };
    },
  },
  add_text: {
    failure: (a) => `add “${String(a.title)}”`,
    async run(a, deps) {
      const botId = id(a);
      const source = await post<Source>(`/api/bots/${botId}/sources/text`, {
        title: a.title,
        text: a.text,
      });
      await refreshContent(deps, botId);
      deps.go(`/bots/${botId}`);
      return {
        result: { ok: true, added: source.title, note: 'It is read in a few seconds.' },
        done: {
          ok: true,
          text: `Added “${source.title}” to ${nameOf(deps, botId)}`,
          to: `/bots/${botId}`,
        },
      };
    },
  },
  add_qa_pairs: {
    failure: () => 'add the questions',
    async run(a, deps) {
      const botId = id(a);
      const pairs = a.pairs as { question: string; answer: string }[];
      await post<Source>(`/api/bots/${botId}/sources/faqs`, { items: pairs });
      await refreshContent(deps, botId);
      deps.go(`/bots/${botId}`);
      return {
        result: { ok: true, added: pairs.length, note: 'They are read in a few seconds.' },
        done: {
          ok: true,
          text: `Added ${plural(pairs.length, 'question')} to ${nameOf(deps, botId)}`,
          to: `/bots/${botId}`,
        },
      };
    },
  },
  add_website_content: {
    failure: (a) => `read ${String(a.url)}`,
    async run(a, deps) {
      const botId = id(a);
      await post<Source>(`/api/bots/${botId}/sources/website`, { url: a.url });
      await refreshContent(deps, botId);
      deps.go(`/bots/${botId}`);
      return {
        result: { ok: true, note: 'The page is being read; it can take a minute.' },
        done: {
          ok: true,
          text: `Reading ${String(a.url)} for ${nameOf(deps, botId)}`,
          to: `/bots/${botId}`,
        },
      };
    },
  },
  rename_bot: {
    failure: (a, deps) =>
      typeof a.name === 'string'
        ? `rename ${nameOf(deps, a.bot_id)}`
        : `change the handle of ${nameOf(deps, a.bot_id)}`,
    async run(a, deps) {
      const botId = id(a);
      const before = nameOf(deps, botId);
      // The bot list the AI sees next already has the new name: the result says what it was.
      const was = botOf(deps, botId);
      const newName = typeof a.name === 'string';
      const newHandle = typeof a.handle === 'string';
      const bot = await patch<Bot>(`/api/bots/${botId}`, {
        ...(newName ? { name: a.name } : {}),
        ...(newHandle ? { handle: a.handle } : {}),
      });
      deps.queryClient.setQueryData(['bot', botId], bot);
      // Its link and QR code carry the handle.
      void deps.queryClient.invalidateQueries({ queryKey: ['web', botId] });
      await deps.queryClient.invalidateQueries({ queryKey: ['bots'] });
      deps.go(`/bots/${botId}/settings`, 'bot-basics');
      return {
        result: {
          ok: true,
          ...(newName && was ? { renamed_from: was.name } : {}),
          name: bot.name,
          ...(newHandle && was ? { handle_was: was.handle } : {}),
          handle: bot.handle,
          handle_fixed: bot.handleLocked === true,
        },
        done: {
          ok: true,
          text: newName
            ? `Renamed ${before} to “${bot.name}”${newHandle ? `, handle ${bot.handle}` : ''}`
            : `Changed the handle of “${bot.name}” to ${bot.handle}`,
          to: `/bots/${botId}/settings`,
        },
      };
    },
  },
  set_bot_status: {
    failure: (a, deps) =>
      a.status === 'live'
        ? `put ${nameOf(deps, a.bot_id)} live`
        : `pause ${nameOf(deps, a.bot_id)}`,
    confirm: (a, deps) =>
      a.status === 'live'
        ? {
            text: `Put ${nameOf(deps, a.bot_id)} live? Customers start getting answers from it.`,
            yes: 'Yes, put it live',
          }
        : {
            text: `Pause ${nameOf(deps, a.bot_id)}? It stops answering customers until it's live again.`,
            yes: 'Yes, pause it',
          },
    async run(a, deps) {
      const botId = id(a);
      const bot = await patch<Bot>(`/api/bots/${botId}`, { status: a.status });
      deps.queryClient.setQueryData(['bot', botId], bot);
      await deps.queryClient.invalidateQueries({ queryKey: ['bots'] });
      deps.go(`/bots/${botId}/publish`, 'go-live');
      return {
        result: { ok: true, status: bot.status },
        done: {
          ok: true,
          text: bot.status === 'live' ? `“${bot.name}” is live` : `Paused “${bot.name}”`,
          to: `/bots/${botId}/publish`,
        },
      };
    },
  },
  delete_bot: {
    failure: (a, deps) => `delete ${nameOf(deps, a.bot_id)}`,
    // The bot is named from its ID, freshly listed, never from the AI's words: if the AI mixed
    // two bots up, the question names the one that would really go.
    async confirm(a, deps) {
      const { bots } = await botsQuery(deps.queryClient);
      const bot = bots.find((b) => b.id === a.bot_id);
      if (!bot) throw new Error('There is no bot with that bot_id in this account.');
      return {
        text: `Delete “${bot.name}”? It stops answering at once, its website chat, Telegram and WhatsApp are disconnected and its content is removed. This can't be undone.`,
        yes: 'Yes, delete it',
        danger: true,
      };
    },
    async run(a, deps) {
      const botId = id(a);
      const name = botOf(deps, botId)?.name ?? 'the bot';
      await del(`/api/bots/${botId}`);
      // Off its pages first: they would find it gone.
      deps.go('/');
      deps.queryClient.removeQueries({ queryKey: ['bot', botId] });
      await deps.queryClient.invalidateQueries({ queryKey: ['bots'] });
      return {
        result: {
          ok: true,
          deleted: name,
          note: 'Its conversations stay until the retention period ends.',
        },
        done: { ok: true, text: `Deleted “${name}”` },
      };
    },
  },
  add_allowed_website: {
    failure: (a) => `allow ${String(a.address)}`,
    async run(a, deps) {
      const botId = id(a);
      const origin = originOf(String(a.address));
      const web = await patch<WebView>(`/api/bots/${botId}/web`, { addOrigins: [origin] });
      deps.queryClient.setQueryData(['web', botId], web);
      deps.go(`/bots/${botId}/publish`, 'website-steps');
      return {
        result: {
          ok: true,
          allowed_websites: web.allowedOrigins,
          next: 'Step 2: get the website code.',
        },
        done: {
          ok: true,
          text: `Allowed ${origin} for ${nameOf(deps, botId)}`,
          to: `/bots/${botId}/publish`,
        },
      };
    },
  },
  get_website_code: {
    failure: () => 'make the website code',
    async run(a, deps) {
      const botId = id(a);
      const web = await deps.queryClient.fetchQuery({
        queryKey: ['web', botId],
        queryFn: () => get<WebView>(`/api/bots/${botId}/web`),
      });
      let key = web.keys.find((k) => k.kind === 'publishable' && k.publishableKey)?.publishableKey;
      if (!key) {
        const made = await post<{ key: string; info: ApiKey }>(`/api/bots/${botId}/keys`, {
          kind: 'publishable',
        });
        key = made.key;
        await deps.queryClient.invalidateQueries({ queryKey: ['web', botId] });
      }
      const code = `<script src="${web.bubbleUrl}" data-key="${key}" async></script>`;
      deps.go(`/bots/${botId}/publish`, 'website-steps');
      const warnings = [
        web.enabled ? '' : 'The web chat is switched off for this bot (Publish page).',
        web.allowedOrigins.length > 0
          ? ''
          : 'No website is allowed yet: the chat button appears only on allowed websites (step 1).',
        web.live ? '' : 'The bot is not live yet, so the chat will not answer.',
      ].filter(Boolean);
      return {
        result: {
          ok: true,
          code,
          allowed_websites: web.allowedOrigins,
          ...(warnings.length > 0 ? { warnings } : {}),
          next: 'Paste the code just before </body> on the site, then press "Check my site" on the Publish page.',
        },
        done: {
          ok: true,
          text: `The website code for ${nameOf(deps, botId)}`,
          to: `/bots/${botId}/publish`,
          code,
        },
      };
    },
  },
  bot_status: {
    failure: () => 'look the bot up',
    async run(a, deps) {
      const { bots } = await botsQuery(deps.queryClient);
      const bot = bots.find((b) => b.id === a.bot_id);
      if (!bot) throw new Error('There is no bot with that bot_id in this account.');
      return {
        result: {
          name: bot.name,
          type: bot.template,
          status: bot.status,
          content: bot.sources,
          channels: bot.channels.map((c) => `${c.type}: ${c.displayName} (${c.status})`),
        },
        done: { ok: true, text: `Checked “${bot.name}”` },
      };
    },
  },
  open_page: {
    failure: (a) => `open ${PAGE_LABELS[String(a.page)] ?? 'that page'}`,
    async run(a, deps) {
      const page = String(a.page);
      const label = PAGE_LABELS[page] ?? page;
      const path = PAGE_PATHS[page];
      if (path) {
        deps.go(path);
        return { result: { ok: true, opened: label }, done: { ok: true, text: `Opened ${label}` } };
      }
      const spec = BOT_PAGES[page];
      if (!spec) throw new Error('There is no such page.');
      let botId = typeof a.bot_id === 'string' ? a.bot_id : deps.currentBotId();
      if (!botId) {
        const { bots } = await botsQuery(deps.queryClient);
        if (bots.length === 1) botId = bots[0]!.id;
      }
      if (!botId) {
        return {
          result: { error: 'Which bot? Ask the person, then open the page with its bot_id.' },
        };
      }
      deps.go(`/bots/${botId}${spec.tail}`, spec.focus);
      return {
        result: { ok: true, opened: label },
        done: { ok: true, text: `Opened ${label} for ${nameOf(deps, botId)}` },
      };
    },
  },
};

/** Scroll to a part of the page once it has drawn, and outline it for a moment. */
function spotlight(testId: string) {
  let tries = 0;
  const look = () => {
    const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
    if (!element) {
      tries += 1;
      if (tries < 40) setTimeout(look, 100);
      return;
    }
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' });
    element.classList.add('assistant-spotlight');
    setTimeout(() => element.classList.remove('assistant-spotlight'), 2_600);
  };
  setTimeout(look, 50);
}

/** **Bold** and `code` from the AI's words; everything else stays plain text. */
function Rich(props: { text: string }) {
  const parts = props.text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g);
  return (
    <>
      {parts.map((part, i) => {
        if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
          return <strong key={i}>{part.slice(2, -2)}</strong>;
        }
        if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
          return <code key={i}>{part.slice(1, -1)}</code>;
        }
        return part;
      })}
    </>
  );
}

/** Opens and closes the panel: in the sidebar, and in the top bar on small screens. */
export function AssistantLauncher(props: {
  open: boolean;
  onToggle: () => void;
  compact?: boolean;
}) {
  if (props.compact) {
    return (
      <button
        type="button"
        className="ghost icon"
        aria-label="Ask Replyo"
        aria-expanded={props.open}
        onClick={props.onToggle}
      >
        <Sparkles aria-hidden="true" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className="assistant-launch"
      aria-expanded={props.open}
      title={`Ask Replyo to set things up or explain them (${ASSISTANT_SHORTCUT})`}
      onClick={props.onToggle}
    >
      <Sparkles aria-hidden="true" />
      <span>Ask Replyo</span>
      <kbd aria-hidden="true">{ASSISTANT_SHORTCUT}</kbd>
    </button>
  );
}

/**
 * The panel. It stays mounted while closed (the conversation and any running request survive
 * closing it); it draws nothing until opened.
 */
export function Assistant(props: { open: boolean; onOpen: () => void; onClose: () => void }) {
  const { open, onOpen, onClose } = props;
  const can = useCan();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const wire = useRef<Wire[]>([]);
  const nextId = useRef(0);
  const stopped = useRef(false);
  const answerConfirm = useRef<((yes: boolean) => void) | null>(null);
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  // ⌘K / Ctrl K opens it from anywhere (and puts the cursor in it).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (open) input.current?.focus();
        else onOpen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpen]);

  // Opening puts the cursor in the box; closing puts focus back where it was.
  useEffect(() => {
    if (open) {
      returnFocus.current = document.activeElement as HTMLElement | null;
      input.current?.focus();
      return;
    }
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back?.isConnected) back.focus();
  }, [open]);

  // Leaving (signing out, switching account) stops a running turn: its actions were planned for
  // this account, and must not land in the next one.
  useEffect(
    () => () => {
      stopped.current = true;
      answerConfirm.current?.(false);
    },
    [],
  );

  // The newest line stays in view.
  useEffect(() => {
    const element = log.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [entries, busy, open]);

  const add = useCallback((entry: NewEntry) => {
    nextId.current += 1;
    const created = { ...entry, id: nextId.current };
    setEntries((list) => [...list, created]);
    return created.id;
  }, []);

  const deps: Deps = {
    queryClient,
    go: (to, focus) => {
      if (pathname.current !== to) void navigate(to);
      if (focus) spotlight(focus);
    },
    currentBotId: () => BOT_IN_PATH.exec(pathname.current)?.[1],
  };

  const askPerson = (ask: Ask) =>
    new Promise<boolean>((resolve) => {
      const entryId = add({ kind: 'confirm', ...ask });
      answerConfirm.current = (yes) => {
        answerConfirm.current = null;
        setEntries((list) =>
          list.map((e) => (e.id === entryId && e.kind === 'confirm' ? { ...e, answer: yes } : e)),
        );
        resolve(yes);
      };
    });

  /** Runs one proposed action; what it returns is the tool's result for the AI. */
  const perform = async (call: ProposedCall): Promise<string> => {
    const tool = TOOLS[call.name];
    if (call.error || !call.args || !tool) {
      return JSON.stringify({ error: call.error ?? 'That action is not available here.' });
    }
    if (stopped.current) return JSON.stringify({ error: 'The person stopped the assistant.' });
    const args = call.args;
    try {
      if (tool.confirm) {
        const yes = await askPerson(await tool.confirm(args, deps));
        if (!yes) {
          return JSON.stringify({
            ok: false,
            declined: true,
            note: 'The person said no. Do not do it again unless they ask.',
          });
        }
      }
      const outcome = await tool.run(args, deps);
      if (outcome.done) add({ kind: 'done', ...outcome.done });
      return JSON.stringify(outcome.result).slice(0, LIMITS.tool);
    } catch (err) {
      const message = messageOf(err);
      add({ kind: 'done', ok: false, text: `Couldn't ${tool.failure(args, deps)}: ${message}` });
      return JSON.stringify({ error: message }).slice(0, LIMITS.tool);
    }
  };

  const hints = async () => {
    try {
      const { bots } = await botsQuery(queryClient);
      return bots.slice(0, 50).map((b) => ({
        id: b.id,
        name: b.name.slice(0, LIMITS.name),
        status: b.status,
        type: b.template,
        contentReady: b.sources.ready,
      }));
    } catch {
      return [];
    }
  };

  const send = async (text: string) => {
    const message = text.trim().slice(0, LIMITS.user);
    if (!message || busy) return;
    if (looksSecret(message)) {
      add({
        kind: 'notice',
        text: 'That looks like a token or a key, so it wasn’t sent. Keys go into their own form (for Telegram: Publish → Connect Telegram), never into a chat.',
      });
      return;
    }
    setDraft('');
    if (input.current) input.current.style.height = '';
    add({ kind: 'user', text: message });
    wire.current.push({ role: 'user', content: message });
    stopped.current = false;
    setBusy(true);
    let warnedSecret = false;
    try {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const answer = await post<TurnAnswer>('/api/assistant/turn', {
          messages: wire.current.slice(-LIMITS.history),
          page: pathname.current.slice(0, 200),
          bots: await hints(),
        });
        if (stopped.current) {
          add({ kind: 'notice', text: 'Stopped.' });
          return;
        }
        if (answer.secretRemoved && !warnedSecret) {
          warnedSecret = true;
          add({
            kind: 'notice',
            text: 'Something that looked like a key was removed before the AI saw it. Keys go into their own forms, never into a chat.',
          });
        }
        if ('reply' in answer) {
          const reply = answer.reply.slice(0, LIMITS.assistant);
          wire.current.push({ role: 'assistant', content: reply });
          add({ kind: 'assistant', text: reply });
          return;
        }
        const calls = answer.toolCalls.slice(0, LIMITS.calls);
        wire.current.push({
          role: 'assistant',
          content: '',
          toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
        });
        for (const call of calls) {
          wire.current.push({ role: 'tool', toolCallId: call.id, content: await perform(call) });
        }
        if (stopped.current) {
          add({ kind: 'notice', text: 'Stopped.' });
          return;
        }
      }
      add({
        kind: 'notice',
        text: 'That took a lot of steps, so I stopped. Tell me what is left.',
      });
    } catch (err) {
      add({ kind: 'notice', text: messageOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const stop = () => {
    stopped.current = true;
    answerConfirm.current?.(false);
  };

  const startOver = () => {
    wire.current = [];
    setEntries([]);
    input.current?.focus();
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send(draft);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  };

  if (!open) return null;
  const suggestions = can('bots:write') ? SUGGESTIONS.builder : SUGGESTIONS.agent;
  const closeOnSmallScreens = () => {
    if (window.matchMedia('(max-width: 720px)').matches) onClose();
  };

  return (
    <aside
      className="assistant"
      aria-labelledby="assistant-title"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <header className="assistant-head">
        <span className="assistant-mark" aria-hidden="true">
          <Sparkles />
        </span>
        <div className="assistant-heading">
          <h2 id="assistant-title">Replyo assistant</h2>
          <p>Sets things up for you and explains how.</p>
        </div>
        <button
          type="button"
          className="ghost icon"
          aria-label="Start over"
          title="Start over"
          disabled={busy || entries.length === 0}
          onClick={startOver}
        >
          <RotateCcw aria-hidden="true" />
        </button>
        <button
          type="button"
          className="ghost icon"
          aria-label="Close the assistant"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </header>

      <div
        className="assistant-log"
        ref={log}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
      >
        {entries.length === 0 ? (
          <div className="assistant-welcome">
            <p className="assistant-msg ai">
              Hi! Tell me what you want to do — I'll do it here and show you where it lives. Or ask
              how anything works.
            </p>
            <div className="assistant-suggestions" aria-label="Ideas to start with" role="group">
              {suggestions.map((idea) => (
                <button
                  key={idea}
                  type="button"
                  className="secondary small"
                  onClick={() => void send(idea)}
                >
                  {idea}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {entries.map((entry) => {
          switch (entry.kind) {
            case 'user':
              return (
                <p key={entry.id} className="assistant-msg user">
                  {entry.text}
                </p>
              );
            case 'assistant':
              return (
                <p key={entry.id} className="assistant-msg ai">
                  <Rich text={entry.text} />
                </p>
              );
            case 'notice':
              return (
                <p key={entry.id} className="assistant-notice">
                  {entry.text}
                </p>
              );
            case 'done':
              return (
                <div key={entry.id} className={`assistant-done${entry.ok ? ' ok' : ' bad'}`}>
                  {entry.ok ? <Check aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
                  <span>{entry.text}</span>
                  {entry.to ? (
                    <Link to={entry.to} onClick={closeOnSmallScreens}>
                      Open
                    </Link>
                  ) : null}
                  {entry.code ? (
                    <div className="assistant-code">
                      <pre>{entry.code}</pre>
                      <CopyButton value={entry.code} label="Copy the code" />
                    </div>
                  ) : null}
                </div>
              );
            case 'confirm':
              return (
                <div
                  key={entry.id}
                  className={`assistant-confirm${entry.danger ? ' is-danger' : ''}`}
                >
                  <p>{entry.text}</p>
                  {entry.answer === undefined ? (
                    <div className="row">
                      <button
                        type="button"
                        className={entry.danger ? 'danger' : undefined}
                        onClick={() => answerConfirm.current?.(true)}
                      >
                        {entry.yes}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => answerConfirm.current?.(false)}
                      >
                        Not now
                      </button>
                    </div>
                  ) : (
                    <p className="small muted">{entry.answer ? 'You said yes.' : 'Not done.'}</p>
                  )}
                </div>
              );
          }
        })}
        {busy ? (
          <p className="assistant-working" role="status">
            <span className="assistant-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            Working…
          </p>
        ) : null}
      </div>

      <form className="assistant-compose" onSubmit={onSubmit}>
        <textarea
          ref={input}
          rows={1}
          value={draft}
          maxLength={LIMITS.user}
          aria-label="Message to the assistant"
          placeholder="e.g. Make a Q&A bot called Bakery Help"
          onChange={(event) => {
            setDraft(event.target.value);
            const element = event.target;
            element.style.height = 'auto';
            element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
          }}
          onKeyDown={onKeyDown}
        />
        {busy ? (
          <button type="button" className="secondary icon" aria-label="Stop" onClick={stop}>
            <Square aria-hidden="true" />
          </button>
        ) : (
          <button type="submit" className="icon" aria-label="Send message" disabled={!draft.trim()}>
            <ArrowUp aria-hidden="true" />
          </button>
        )}
      </form>
      <p className="assistant-foot">
        It can make mistakes, and it asks before going live. Never paste passwords, tokens or keys
        here.
      </p>
    </aside>
  );
}
