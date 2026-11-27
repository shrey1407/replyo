import {
  ChatPanel,
  createReplyoClient,
  lightTheme,
  ReplyoError,
  ReplyoProvider,
  type ServerSession,
} from '@replyo/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Braces,
  CircleCheck,
  Code,
  Download,
  ExternalLink,
  Globe,
  Info,
  KeyRound,
  Lock,
  MessagesSquare,
  Plus,
  Power,
  RotateCcw,
  Trash,
  TriangleExclamationPoint,
  UserRoundCheck,
} from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { ApiError, del, get, patch, post } from '../api';
import type { ApiKey, Bot, InstallCheck, WebView } from '../types';
import { Badge, ConfirmDialog, ErrorNotice, Loading } from '../ui';
import { CardHead, CopyValue, TimeAgo } from './bot';

/**
 * The bot on the web (Phase 4 on Phase 3's kit): the builder's test chat, and everything needed
 * to put the bot on a website, a link or an app. The dashboard is built on the same kit that
 * developers use: the test chat is `<ChatPanel />` on a session the dashboard's API starts.
 */

export const useWeb = (botId: string) =>
  useQuery({
    queryKey: ['web', botId],
    queryFn: () => get<WebView>(`/api/bots/${botId}/web`),
  });

/** Try the bot before anyone else can: answered even while it's a draft. */
export function TestChat(props: { bot: Bot }) {
  // Each "Start over" mounts a new chat (a new client); the old conversation is deleted.
  const [round, setRound] = useState(0);
  const startOver = useMutation({
    mutationFn: () => post(`/api/bots/${props.bot.id}/test-chat`, { restart: true }),
    onSuccess: () => setRound((r) => r + 1),
  });
  return (
    <section className="card" data-testid="test-chat">
      <CardHead
        icon={MessagesSquare}
        title="Test chat"
        description="It answers the way the live bot will, even before it goes live. Only your team can reach this chat. Answers use AI like any other chat."
        actions={
          <button
            type="button"
            className="secondary small"
            disabled={startOver.isPending}
            onClick={() => startOver.mutate()}
          >
            <RotateCcw aria-hidden="true" />
            Start over
          </button>
        }
      />
      <ErrorNotice error={startOver.error} />
      <TestChatPanel key={round} bot={props.bot} />
    </section>
  );
}

type ChatErrorCode = ConstructorParameters<typeof ReplyoError>[0];

/**
 * The kit shows its own errors' messages as they are, and anything else as "Name: message".
 * The dashboard's errors become the kit's own, so the chat says "…" and never "ApiError: …".
 */
function chatError(err: unknown): ReplyoError {
  if (err instanceof ReplyoError) return err;
  if (err instanceof ApiError) {
    const code: ChatErrorCode =
      err.status === 0
        ? 'network'
        : err.status === 429
          ? 'rate_limited'
          : err.status >= 500
            ? 'server_error'
            : err.status === 404
              ? 'not_found'
              : err.status === 401 || err.status === 403
                ? 'unauthorized'
                : 'unknown';
    return new ReplyoError(code, err.message, err.status || undefined);
  }
  return new ReplyoError('unknown', "The test chat couldn't start. Please try again.");
}

function TestChatPanel(props: { bot: Bot }) {
  const botId = props.bot.id;
  const client = useMemo(
    () =>
      createReplyoClient({
        // The chat API, on the dashboard's own origin (D-072).
        apiUrl: window.location.origin,
        storage: null,
        getSession: async () => {
          try {
            return await post<ServerSession>(`/api/bots/${botId}/test-chat`, {});
          } catch (err) {
            throw chatError(err);
          }
        },
      }),
    [botId],
  );
  const accent = props.bot.appearance.accentColor;
  // Light, like the bot's own link page and bubble: this is how people will see it.
  const theme = useMemo(() => lightTheme(accent ? { accentColor: accent } : {}), [accent]);
  return (
    <div className="test-chat">
      <ReplyoProvider apiUrl={window.location.origin} client={client} theme={theme}>
        <ChatPanel />
      </ReplyoProvider>
    </div>
  );
}

/** A website, the shareable link, or an app: where the bot can chat on the web. */
export function WebPublish(props: { bot: Bot; canManage: boolean }) {
  const web = useWeb(props.bot.id);
  if (web.isPending) return <Loading what="the web options" />;
  if (web.error) return <ErrorNotice error={web.error} />;
  return <WebOptions bot={props.bot} web={web.data} canManage={props.canManage} />;
}

/**
 * A change to the web settings: the answer shows at once, then the web view is fetched again,
 * so a slower answer to an earlier request (or a key made meanwhile) can't put back old values.
 */
function useWebChange(botId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { enabled?: boolean; addOrigins?: string[]; removeOrigins?: string[] }) =>
      patch<WebView>(`/api/bots/${botId}/web`, body),
    onSuccess: (next) => {
      queryClient.setQueryData(['web', botId], next);
      return queryClient.invalidateQueries({ queryKey: ['web', botId] });
    },
  });
}

function WebOptions(props: { bot: Bot; web: WebView; canManage: boolean }) {
  const { bot, web, canManage } = props;
  const toggle = useWebChange(bot.id);
  const key =
    web.keys.find((k) => k.kind === 'publishable' && k.publishableKey)?.publishableKey ?? undefined;
  return (
    <div className="stack builder-web" data-testid="web-card">
      <section className="card">
        <CardHead
          icon={Globe}
          title="Website, link and app"
          description="Chat on the bot's own page, in a bubble on your website, or inside your app."
          actions={
            <>
              <Badge tone={web.enabled ? 'ok' : 'warn'}>
                <span className="builder-dot" aria-hidden="true" />
                {web.enabled ? 'On' : 'Off'}
              </Badge>
              {canManage ? (
                <button
                  type="button"
                  className={web.enabled ? 'secondary small' : 'small'}
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate({ enabled: !web.enabled })}
                >
                  <Power aria-hidden="true" />
                  {web.enabled ? 'Switch off' : 'Switch on'}
                </button>
              ) : null}
            </>
          }
        />
        <ErrorNotice error={toggle.error} />
        {!web.live ? (
          <div className="notice warn builder-notice">
            <TriangleExclamationPoint aria-hidden="true" />
            <span className="builder-notice-body">
              The bot is not live yet: people can open the chat, but it answers only once it goes
              live (above).
            </span>
          </div>
        ) : null}
        <LinkSection bot={bot} web={web} />
      </section>

      <WebsiteSteps bot={bot} web={web} publishableKey={key} canManage={canManage} />

      {/* What most owners never need, out of the way until someone asks for it. */}
      <details className="builder-dev">
        <summary>
          <Braces aria-hidden="true" />
          For developers: React apps, API keys and logged-in customers
        </summary>
        <div className="stack builder-dev-body">
          <ReactSnippet web={web} publishableKey={key} />
          <Keys bot={bot} keys={web.keys} canManage={canManage} />
          <IdentitySecrets bot={bot} web={web} canManage={canManage} />
        </div>
      </details>
    </div>
  );
}

function LinkSection(props: { bot: Bot; web: WebView }) {
  const { web } = props;
  const qr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(web.qrSvg)}`;
  return (
    <div className="builder-link">
      <img className="qr" src={qr} alt="QR code for the bot's link" width={132} height={132} />
      <div className="builder-link-body">
        <h3>Shareable link</h3>
        <p>The bot's own chat page: no website needed. Share it, or print the QR code.</p>
        <div className="builder-code-row">
          <code className="builder-url" data-testid="link-url">
            {web.linkUrl}
          </code>
          <CopyValue value={web.linkUrl} />
        </div>
        <div className="builder-link-actions">
          <a
            className="button secondary small"
            href={web.linkUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink aria-hidden="true" />
            Open link page
          </a>
          <a className="button secondary small" href={qr} download={`${props.bot.handle}-qr.svg`}>
            <Download aria-hidden="true" />
            Download QR
          </a>
        </div>
      </div>
    </div>
  );
}

/** Step 1 of putting the chat on a website: the sites it may appear on. */
function WebsiteList(props: { bot: Bot; web: WebView; canManage: boolean }) {
  const [value, setValue] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const add = useWebChange(props.bot.id);
  const remove = useWebChange(props.bot.id);
  const busy = add.isPending || remove.isPending;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const origin = value.trim();
    if (!origin) return;
    // The box empties only once the website is on the list.
    add.mutate({ addOrigins: [origin] }, { onSuccess: () => setValue('') });
  };
  return (
    <>
      {props.web.allowedOrigins.length === 0 ? (
        <p className="builder-none">
          <Info aria-hidden="true" />
          No website yet.
        </p>
      ) : (
        <ul className="builder-list">
          {props.web.allowedOrigins.map((origin) => (
            <li key={origin}>
              <Globe aria-hidden="true" />
              <code>{origin}</code>
              {props.canManage ? (
                <button
                  type="button"
                  className="secondary danger small"
                  disabled={busy}
                  onClick={() => {
                    remove.reset();
                    setRemoving(origin);
                  }}
                >
                  <Trash aria-hidden="true" />
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {props.canManage ? (
        <>
          <form className="builder-inline-form" onSubmit={submit}>
            <input
              type="text"
              aria-label="Website address"
              placeholder="https://your-shop.example"
              value={value}
              disabled={add.isPending}
              onChange={(e) => setValue(e.target.value)}
            />
            <button type="submit" className="secondary" disabled={busy}>
              <Plus aria-hidden="true" />
              {add.isPending ? 'Adding…' : 'Add website'}
            </button>
          </form>
          {add.error ? (
            <div style={{ marginTop: 12 }}>
              <ErrorNotice error={add.error} />
            </div>
          ) : null}
        </>
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        title="Remove this website?"
        confirmLabel="Remove"
        danger
        busy={remove.isPending}
        error={remove.error}
        onCancel={() => setRemoving(null)}
        onConfirm={() =>
          removing &&
          remove.mutate({ removeOrigins: [removing] }, { onSuccess: () => setRemoving(null) })
        }
      >
        <p>
          The chat bubble and the React kit stop working on {removing} at once. The link page keeps
          working.
        </p>
      </ConfirmDialog>
    </>
  );
}

const CHECK_WORDS: Record<InstallCheck['status'], string> = {
  installed: 'Found it: the chat is on this website.',
  not_allowed: "The code is there, but this website isn't on the list yet: add it in step 1.",
  wrong_key: "There's a Replyo code on that page, but an old one: copy it again from step 2.",
  missing:
    "No Replyo code on that page yet. Paste it before </body>. (Code added later by a tag manager can't be seen from here.)",
  unreachable: "Couldn't load that page",
};

/**
 * Putting the chat on a website, as three steps anyone can follow: the site's address, the code
 * (its publishable key is made on the spot — nobody needs to know what one is), and pasting it.
 */
function WebsiteSteps(props: {
  bot: Bot;
  web: WebView;
  publishableKey: string | undefined;
  canManage: boolean;
}) {
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const check = useMutation({
    mutationFn: (address: string) =>
      post<InstallCheck>(`/api/bots/${props.bot.id}/web/check`, { url: address }),
  });
  const makeCode = useMutation({
    mutationFn: () =>
      post<{ key: string; info: ApiKey }>(`/api/bots/${props.bot.id}/keys`, {
        kind: 'publishable',
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['web', props.bot.id] }),
  });
  const tag = props.publishableKey
    ? `<script src="${props.web.bubbleUrl}" data-key="${props.publishableKey}" async></script>`
    : undefined;
  const hasSite = props.web.allowedOrigins.length > 0;
  const result = check.data;
  return (
    <section className="card" data-testid="website-steps">
      <CardHead
        icon={Code}
        title="Add the chat to your website"
        description="Three steps. A chat button then appears in the corner of every page of your site."
      />
      <ol className="builder-steps">
        <li className={hasSite ? 'done' : ''}>
          <div className="builder-step-head">
            <h3>Your website's address</h3>
            <p>The chat only appears on websites listed here, so nobody can copy it elsewhere.</p>
          </div>
          <WebsiteList bot={props.bot} web={props.web} canManage={props.canManage} />
        </li>
        <li className={tag ? 'done' : ''}>
          <div className="builder-step-head">
            <h3>Copy your code</h3>
            <p>One line that loads the chat. It's the same for every page.</p>
          </div>
          {tag ? (
            <div className="snippet">
              <pre data-testid="script-tag">{tag}</pre>
              <CopyValue value={tag} />
            </div>
          ) : props.canManage ? (
            <>
              <button type="button" disabled={makeCode.isPending} onClick={() => makeCode.mutate()}>
                <Code aria-hidden="true" />
                {makeCode.isPending ? 'Making your code…' : 'Get my code'}
              </button>
              <ErrorNotice error={makeCode.error} />
            </>
          ) : (
            <p className="muted small">An owner or admin needs to get the code first.</p>
          )}
        </li>
        <li className={result?.status === 'installed' ? 'done' : ''}>
          <div className="builder-step-head">
            <h3>Paste it into your website</h3>
            <p>
              Just before <code>&lt;/body&gt;</code>, or once in your site's template so it's on
              every page. Shopify: Online Store → Themes → Edit code → <code>theme.liquid</code>.
              WordPress: a "header and footer scripts" plugin. Wix and Squarespace: Settings →
              Custom code. Then check it here:
            </p>
          </div>
          <form
            className="builder-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) check.mutate(url.trim());
            }}
          >
            <input
              type="text"
              aria-label="A page with the script tag"
              placeholder="https://your-shop.example/page"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
            <button type="submit" className="secondary" disabled={check.isPending}>
              {check.isPending ? 'Checking…' : 'Check my site'}
            </button>
          </form>
          {check.error ? (
            <div style={{ marginTop: 12 }}>
              <ErrorNotice error={check.error} />
            </div>
          ) : null}
          {result ? (
            <div
              className={`notice builder-notice ${result.status === 'installed' ? 'ok' : 'warn'}`}
              role="status"
            >
              {result.status === 'installed' ? (
                <CircleCheck aria-hidden="true" />
              ) : (
                <TriangleExclamationPoint aria-hidden="true" />
              )}
              <span className="builder-notice-body">
                {CHECK_WORDS[result.status]}
                {result.status === 'unreachable' ? `: ${result.reason}` : ` (${result.origin})`}
              </span>
            </div>
          ) : null}
        </li>
      </ol>
    </section>
  );
}

function ReactSnippet(props: { web: WebView; publishableKey: string | undefined }) {
  if (!props.publishableKey) return null;
  const code = `import { ChatBubble, ReplyoProvider } from '@replyo/react';

<ReplyoProvider apiUrl="${props.web.apiUrl}" publishableKey="${props.publishableKey}">
  <App />
  <ChatBubble />
</ReplyoProvider>;`;
  return (
    <section className="card">
      <CardHead
        icon={Braces}
        title="In your React app"
        description={
          <>
            Install <code>@replyo/react</code>, then wrap your app. Add the app's address to the
            websites above.
          </>
        }
      />
      <div className="snippet">
        <pre>npm install @replyo/react</pre>
        <CopyValue value="npm install @replyo/react" />
      </div>
      <div className="snippet">
        <pre data-testid="react-snippet">{code}</pre>
        <CopyValue value={code} />
      </div>
    </section>
  );
}

const KEY_KINDS: Record<ApiKey['kind'], string> = {
  publishable: 'Publishable key',
  secret: 'Secret key',
};

function Keys(props: { bot: Bot; keys: ApiKey[]; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [shown, setShown] = useState<{ key: string; kind: ApiKey['kind'] } | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['web', props.bot.id] });
  const create = useMutation({
    mutationFn: (kind: ApiKey['kind']) =>
      post<{ key: string; info: ApiKey }>(`/api/bots/${props.bot.id}/keys`, { kind }),
    onSuccess: (made) => {
      setShown({ key: made.key, kind: made.info.kind });
      void refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${props.bot.id}/keys/${id}`),
    onSuccess: () => {
      setRevoking(null);
      void refresh();
    },
  });
  return (
    <section className="card">
      <CardHead
        icon={KeyRound}
        title="API keys"
        description={
          <>
            Publishable keys (<code>pk_</code>) go in web pages and apps. Secret keys (
            <code>sk_</code>) are for your own servers only: never put one in a page.
          </>
        }
        actions={
          props.canManage ? (
            <>
              <button
                type="button"
                className="secondary small"
                disabled={create.isPending}
                onClick={() => create.mutate('publishable')}
              >
                <Plus aria-hidden="true" />
                New publishable key
              </button>
              <button
                type="button"
                className="secondary small"
                disabled={create.isPending}
                onClick={() => create.mutate('secret')}
              >
                <Plus aria-hidden="true" />
                New secret key
              </button>
            </>
          ) : null
        }
      />
      <ErrorNotice error={create.error} />
      {shown?.kind === 'secret' ? (
        <div className="notice ok builder-notice" role="status">
          <KeyRound aria-hidden="true" />
          <div className="builder-notice-body">
            <p>
              <strong>Copy this secret key now: it is not shown again.</strong>
            </p>
            <div className="builder-code-row">
              <code className="builder-url" data-testid="new-secret-key">
                {shown.key}
              </code>
              <CopyValue value={shown.key} />
            </div>
          </div>
        </div>
      ) : null}
      {props.keys.length === 0 ? (
        <p className="builder-none">
          <Info aria-hidden="true" />
          No keys yet.
        </p>
      ) : (
        <div className="table-wrap builder-keys">
          <table>
            <thead>
              <tr>
                <th>Key</th>
                <th>Kind</th>
                <th>Made</th>
                <th>Last used</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {props.keys.map((k) => (
                <tr key={k.id}>
                  <td>
                    <span className="builder-key-cell">
                      <code>{k.label}</code>
                      {k.leakedAt ? <Badge tone="bad">Seen in a browser</Badge> : null}
                    </span>
                  </td>
                  <td>
                    <Badge tone={k.kind === 'secret' ? 'warn' : 'accent'}>
                      {KEY_KINDS[k.kind]}
                    </Badge>
                  </td>
                  <td className="builder-when">
                    <TimeAgo iso={k.createdAt} />
                  </td>
                  <td className="builder-when">
                    <TimeAgo iso={k.lastUsedAt} empty="Never" />
                  </td>
                  <td>
                    {props.canManage ? (
                      <div className="builder-row-actions">
                        <button
                          type="button"
                          className="secondary danger small"
                          title="Revoke"
                          onClick={() => {
                            revoke.reset();
                            setRevoking(k);
                          }}
                        >
                          <Trash aria-hidden="true" />
                          <span className="builder-btn-label">Revoke</span>
                        </button>
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={revoking !== null}
        title="Revoke this key?"
        confirmLabel="Revoke"
        danger
        busy={revoke.isPending}
        error={revoke.error}
        onCancel={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
      >
        <p>
          Every site and app using {revoking?.label} stops chatting at once, and so do the chats it
          started. This can't be undone.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function IdentitySecrets(props: { bot: Bot; web: WebView; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [secret, setSecret] = useState<string | null>(null);
  const rotate = useMutation({
    mutationFn: () => post<{ secret: string }>(`/api/bots/${props.bot.id}/identity-secret`, {}),
    onSuccess: (made) => {
      setSecret(made.secret);
      void queryClient.invalidateQueries({ queryKey: ['web', props.bot.id] });
    },
  });
  const current = props.web.identitySecrets.find((s) => s.current);
  return (
    <section className="card">
      <CardHead
        icon={UserRoundCheck}
        title="Logged-in customers"
        description="If your site has accounts, your server signs a short token saying who is logged in, with this secret, and the bot can then show them their own orders. Keep it on your server."
        actions={
          props.canManage ? (
            <button
              type="button"
              className="secondary small"
              disabled={rotate.isPending}
              onClick={() => rotate.mutate()}
            >
              <KeyRound aria-hidden="true" />
              {current ? 'Make a new secret' : 'Make a secret'}
            </button>
          ) : null
        }
      />
      <ErrorNotice error={rotate.error} />
      {secret ? (
        <div className="notice ok builder-notice" role="status">
          <KeyRound aria-hidden="true" />
          <div className="builder-notice-body">
            <p>
              <strong>Copy this secret now: it is not shown again.</strong>
              {props.web.identitySecrets.length > 1
                ? ' The old one keeps working for 10 more minutes, so your site has time to switch.'
                : ''}
            </p>
            <div className="builder-code-row">
              <code className="builder-url" data-testid="new-identity-secret">
                {secret}
              </code>
              <CopyValue value={secret} />
            </div>
          </div>
        </div>
      ) : null}
      {current ? (
        <p className="builder-secret">
          <Lock aria-hidden="true" />
          <span>
            Current secret: <code>{current.label}</code>, made <TimeAgo iso={current.createdAt} />.
          </span>
        </p>
      ) : (
        <p className="builder-none">
          <Info aria-hidden="true" />
          No secret yet.
        </p>
      )}
    </section>
  );
}
