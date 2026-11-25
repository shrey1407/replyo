import {
  ChatPanel,
  createReplyoClient,
  lightTheme,
  ReplyoProvider,
  type ServerSession,
} from '@replyo/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { del, get, patch, post } from '../api';
import { when } from '../format';
import type { ApiKey, Bot, InstallCheck, WebView } from '../types';
import { Badge, ConfirmDialog, CopyButton, ErrorNotice, Loading } from '../ui';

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
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>Test chat</h2>
        <button
          type="button"
          className="secondary"
          disabled={startOver.isPending}
          onClick={() => startOver.mutate()}
        >
          Start over
        </button>
      </div>
      <p className="muted">
        It answers the way the live bot will, even before it goes live. Only your team can reach
        this chat. Answers use AI like any other chat.
      </p>
      <ErrorNotice error={startOver.error} />
      <TestChatPanel key={round} bot={props.bot} />
    </section>
  );
}

function TestChatPanel(props: { bot: Bot }) {
  const botId = props.bot.id;
  const client = useMemo(
    () =>
      createReplyoClient({
        // The chat API, on the dashboard's own origin (D-072).
        apiUrl: window.location.origin,
        storage: null,
        getSession: () => post<ServerSession>(`/api/bots/${botId}/test-chat`, {}),
      }),
    [botId],
  );
  const accent = props.bot.appearance.accentColor;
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

function WebOptions(props: { bot: Bot; web: WebView; canManage: boolean }) {
  const { bot, web, canManage } = props;
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (body: { enabled?: boolean; addOrigins?: string[]; removeOrigins?: string[] }) =>
      patch<WebView>(`/api/bots/${bot.id}/web`, body),
    onSuccess: (next) => queryClient.setQueryData(['web', bot.id], next),
  });
  const key =
    web.keys.find((k) => k.kind === 'publishable' && k.publishableKey)?.publishableKey ?? undefined;
  return (
    <section className="card stack" data-testid="web-card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>Website, link and app</h2>
        <span className="row">
          <Badge tone={web.enabled ? 'ok' : 'warn'}>{web.enabled ? 'On' : 'Off'}</Badge>
          {canManage ? (
            <button
              type="button"
              className="secondary"
              disabled={change.isPending}
              onClick={() => change.mutate({ enabled: !web.enabled })}
            >
              {web.enabled ? 'Switch off' : 'Switch on'}
            </button>
          ) : null}
        </span>
      </div>
      <ErrorNotice error={change.error} />
      {!web.live ? (
        <div className="notice warn">
          The bot is not live yet: people can open the chat, but it answers only once it goes live
          (above).
        </div>
      ) : null}

      <LinkSection bot={bot} web={web} />
      <Websites web={web} canManage={canManage} change={change} />
      <ScriptTag bot={bot} web={web} publishableKey={key} canManage={canManage} />
      <ReactSnippet web={web} publishableKey={key} />
      <Keys bot={bot} keys={web.keys} canManage={canManage} />
      <IdentitySecrets bot={bot} web={web} canManage={canManage} />
    </section>
  );
}

function LinkSection(props: { bot: Bot; web: WebView }) {
  const { web } = props;
  const qr = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(web.qrSvg)}`;
  return (
    <div className="row" style={{ alignItems: 'flex-start', gap: '1.25rem' }}>
      <img className="qr" src={qr} alt="QR code for the bot's link" width={132} height={132} />
      <div className="stack" style={{ flex: 1 }}>
        <h3 style={{ margin: 0 }}>Shareable link</h3>
        <p className="muted" style={{ margin: 0 }}>
          The bot's own chat page: no website needed. Share it, or print the QR code.
        </p>
        <div className="row">
          <code data-testid="link-url">{web.linkUrl}</code>
          <CopyButton value={web.linkUrl} />
          <a href={web.linkUrl} target="_blank" rel="noopener noreferrer">
            Open link page
          </a>
          <a href={qr} download={`${props.bot.handle}-qr.svg`}>
            Download QR
          </a>
        </div>
      </div>
    </div>
  );
}

function Websites(props: {
  web: WebView;
  canManage: boolean;
  change: { mutate: (body: { addOrigins?: string[]; removeOrigins?: string[] }) => void };
}) {
  const [value, setValue] = useState('');
  const add = (e: FormEvent) => {
    e.preventDefault();
    const origin = value.trim();
    if (!origin) return;
    props.change.mutate({ addOrigins: [origin] });
    setValue('');
  };
  return (
    <div className="stack">
      <h3 style={{ margin: 0 }}>Websites it may run on</h3>
      <p className="muted" style={{ margin: 0 }}>
        The bubble and the React kit only work on these sites (the link page always works).
      </p>
      {props.web.allowedOrigins.length === 0 ? (
        <p className="muted small">None yet.</p>
      ) : (
        <ul className="list">
          {props.web.allowedOrigins.map((origin) => (
            <li key={origin} className="row" style={{ justifyContent: 'space-between' }}>
              <code>{origin}</code>
              {props.canManage ? (
                <button
                  type="button"
                  className="link"
                  onClick={() => props.change.mutate({ removeOrigins: [origin] })}
                >
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {props.canManage ? (
        <form className="row" onSubmit={add}>
          <input
            type="text"
            aria-label="Website address"
            placeholder="https://your-shop.example"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            style={{ flex: 1 }}
          />
          <button type="submit" className="secondary">
            Add website
          </button>
        </form>
      ) : null}
    </div>
  );
}

const CHECK_WORDS: Record<InstallCheck['status'], string> = {
  installed: 'Found it: the chat is on this website.',
  not_allowed: "The script is there, but this website isn't allowed yet: add it above.",
  wrong_key: "There's a Replyo script, but with another key: copy the script tag again.",
  missing:
    "No Replyo script on that page. Paste the script tag before </body>. (Scripts added later by a tag manager can't be seen from here.)",
  unreachable: "Couldn't load that page",
};

function ScriptTag(props: {
  bot: Bot;
  web: WebView;
  publishableKey: string | undefined;
  canManage: boolean;
}) {
  const [url, setUrl] = useState('');
  const check = useMutation({
    mutationFn: (address: string) =>
      post<InstallCheck>(`/api/bots/${props.bot.id}/web/check`, { url: address }),
  });
  const tag = props.publishableKey
    ? `<script src="${props.web.bubbleUrl}" data-key="${props.publishableKey}" async></script>`
    : undefined;
  const result = check.data;
  return (
    <div className="stack">
      <h3 style={{ margin: 0 }}>A chat bubble on any website</h3>
      {tag ? (
        <>
          <p className="muted" style={{ margin: 0 }}>
            Paste this into your website, just before <code>&lt;/body&gt;</code>.
          </p>
          <div className="snippet">
            <pre data-testid="script-tag">{tag}</pre>
            <CopyButton value={tag} />
          </div>
          <form
            className="row"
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
              style={{ flex: 1 }}
            />
            <button type="submit" className="secondary" disabled={check.isPending}>
              {check.isPending ? 'Checking…' : 'Check my site'}
            </button>
          </form>
          <ErrorNotice error={check.error} />
          {result ? (
            <div
              className={`notice ${result.status === 'installed' ? 'ok' : 'warn'}`}
              role="status"
            >
              {CHECK_WORDS[result.status]}
              {result.status === 'unreachable' ? `: ${result.reason}` : ` (${result.origin})`}
            </div>
          ) : null}
        </>
      ) : (
        <p className="muted" style={{ margin: 0 }}>
          {props.canManage
            ? 'Make a publishable key below to get the script tag.'
            : 'An owner needs to make a publishable key first.'}
        </p>
      )}
    </div>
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
    <div className="stack">
      <h3 style={{ margin: 0 }}>In your React app</h3>
      <p className="muted" style={{ margin: 0 }}>
        Install <code>@replyo/react</code>, then wrap your app. Add the app's address to the
        websites above.
      </p>
      <div className="snippet">
        <pre>npm install @replyo/react</pre>
        <CopyButton value="npm install @replyo/react" />
      </div>
      <div className="snippet">
        <pre data-testid="react-snippet">{code}</pre>
        <CopyButton value={code} />
      </div>
    </div>
  );
}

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
    <div className="stack">
      <h3 style={{ margin: 0 }}>API keys</h3>
      <p className="muted" style={{ margin: 0 }}>
        Publishable keys (<code>pk_</code>) go in web pages and apps. Secret keys (<code>sk_</code>)
        are for your own servers only: never put one in a page.
      </p>
      {shown?.kind === 'secret' ? (
        <div className="notice ok" role="status">
          <p>
            <strong>Copy this secret key now: it is not shown again.</strong>
          </p>
          <p className="row">
            <code data-testid="new-secret-key">{shown.key}</code> <CopyButton value={shown.key} />
          </p>
        </div>
      ) : null}
      {props.keys.length === 0 ? (
        <p className="muted small">No keys yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Key</th>
              <th>Kind</th>
              <th>Made</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.keys.map((k) => (
              <tr key={k.id}>
                <td>
                  <code>{k.label}</code>
                  {k.leakedAt ? <Badge tone="bad">seen in a browser</Badge> : null}
                </td>
                <td>{k.kind}</td>
                <td>{when(k.createdAt)}</td>
                <td>{k.lastUsedAt ? when(k.lastUsedAt) : 'never'}</td>
                <td>
                  {props.canManage ? (
                    <button type="button" className="link" onClick={() => setRevoking(k)}>
                      Revoke
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {props.canManage ? (
        <div className="row">
          <button
            type="button"
            className="secondary"
            disabled={create.isPending}
            onClick={() => create.mutate('publishable')}
          >
            New publishable key
          </button>
          <button
            type="button"
            className="secondary"
            disabled={create.isPending}
            onClick={() => create.mutate('secret')}
          >
            New secret key
          </button>
        </div>
      ) : null}
      <ErrorNotice error={create.error ?? revoke.error} />
      <ConfirmDialog
        open={revoking !== null}
        title="Revoke this key?"
        confirmLabel="Revoke"
        danger
        busy={revoke.isPending}
        onCancel={() => setRevoking(null)}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
      >
        <p>
          Every site and app using {revoking?.label} stops chatting at once, and so do the chats it
          started. This can't be undone.
        </p>
      </ConfirmDialog>
    </div>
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
    <div className="stack">
      <h3 style={{ margin: 0 }}>Logged-in customers</h3>
      <p className="muted" style={{ margin: 0 }}>
        If your site has accounts, your server signs a short token saying who is logged in, with
        this secret, and the bot can then show them their own orders. Keep it on your server.
      </p>
      {secret ? (
        <div className="notice ok" role="status">
          <p>
            <strong>Copy this secret now: it is not shown again.</strong>
            {props.web.identitySecrets.length > 1
              ? ' The old one keeps working for 10 more minutes, so your site has time to switch.'
              : ''}
          </p>
          <p className="row">
            <code data-testid="new-identity-secret">{secret}</code> <CopyButton value={secret} />
          </p>
        </div>
      ) : null}
      <p className="small" style={{ margin: 0 }}>
        {current ? (
          <>
            Current secret: <code>{current.label}</code>, made {when(current.createdAt)}.
          </>
        ) : (
          'No secret yet.'
        )}
      </p>
      {props.canManage ? (
        <div>
          <button
            type="button"
            className="secondary"
            disabled={rotate.isPending}
            onClick={() => rotate.mutate()}
          >
            {current ? 'Make a new secret' : 'Make a secret'}
          </button>
        </div>
      ) : null}
      <ErrorNotice error={rotate.error} />
    </div>
  );
}
