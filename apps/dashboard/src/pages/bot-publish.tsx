import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { del, get, patch, post } from '../api';
import { useCan } from '../session';
import type { Bot, Channel, Source } from '../types';
import { Badge, ConfirmDialog, CopyButton, ErrorNotice, Field, Loading } from '../ui';
import { useBot, useBotId } from './bot';

/**
 * Publish: switch the bot on, and put it where people are. Telegram and WhatsApp are here now;
 * the test chat and the web options (script tag, link and QR code, React snippet, API keys)
 * arrive with the web kit (track A) and slot into the marked places below.
 */
export function Publish() {
  const botId = useBotId();
  const can = useCan();
  const bot = useBot(botId);
  const channels = useQuery({
    queryKey: ['channels', botId],
    queryFn: () => get<{ channels: Channel[] }>(`/api/bots/${botId}/channels`),
  });
  if (bot.isPending || channels.isPending) return <Loading what="publishing options" />;
  if (bot.error ?? channels.error) return <ErrorNotice error={bot.error ?? channels.error} />;
  const b = bot.data;
  const telegram = channels.data.channels.find((c) => c.type === 'telegram');
  const whatsapp = channels.data.channels.find((c) => c.type === 'whatsapp');
  return (
    <div className="stack" style={{ maxWidth: 820 }}>
      <GoLive bot={b} canChange={can('bots:write')} />

      <section className="card placeholder" data-testid="test-chat-placeholder">
        <h2>Test chat</h2>
        <p>
          Try the bot here before people see it. This arrives with the web kit (Phase 3): the kit's
          chat panel will sit in this box.
        </p>
      </section>

      <TelegramCard bot={b} channel={telegram} canConnect={can('channels:manage')} />
      <WhatsAppCard bot={b} channel={whatsapp} canConnect={can('channels:manage')} />

      <section className="card placeholder" data-testid="web-publish-placeholder">
        <h2>Website, link and app</h2>
        <p>
          A script tag for any website (with an install check), a shareable link with its QR code,
          the React snippet and API keys — these arrive with the web kit (Phase 3).
        </p>
      </section>

      <section className="card">
        <h2>Privacy notice</h2>
        <p>
          Every bot has its own privacy page. It is linked from the first message people see, and
          Telegram asks you to set it in @BotFather.
        </p>
        <div className="row">
          <code>{b.privacyUrl}</code>
          <CopyButton value={b.privacyUrl} />
          <a href={b.privacyUrl} target="_blank" rel="noopener noreferrer">
            Open
          </a>
        </div>
      </section>
    </div>
  );
}

/** Draft → live: a draft saves messages but doesn't answer. Warns when there's no content. */
function GoLive(props: { bot: Bot; canChange: boolean }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const sources = useQuery({
    queryKey: ['sources', props.bot.id],
    queryFn: () => get<{ sources: Source[] }>(`/api/bots/${props.bot.id}/sources`),
    enabled: props.canChange,
  });
  const setStatus = useMutation({
    mutationFn: (status: Bot['status']) => patch<Bot>(`/api/bots/${props.bot.id}`, { status }),
    onSuccess: (next) => {
      setConfirm(false);
      queryClient.setQueryData(['bot', props.bot.id], next);
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
    },
  });
  const ready = sources.data?.sources.some((s) => s.status === 'ready') ?? false;
  const live = props.bot.status === 'live';
  return (
    <section className="card">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h2 style={{ margin: 0 }}>
            Status:{' '}
            <Badge tone={live ? 'ok' : 'warn'}>
              {live ? 'Live' : props.bot.status === 'draft' ? 'Draft' : 'Paused'}
            </Badge>
          </h2>
          <p className="muted" style={{ margin: '0.25rem 0 0' }}>
            {live
              ? 'The bot answers everywhere it is connected.'
              : 'Messages are saved, but the bot does not answer until it goes live.'}
          </p>
        </div>
        {props.canChange ? (
          live ? (
            <button type="button" className="secondary" onClick={() => setStatus.mutate('paused')}>
              Pause
            </button>
          ) : (
            <button
              type="button"
              onClick={() => (ready ? setStatus.mutate('live') : setConfirm(true))}
            >
              Go live
            </button>
          )
        ) : null}
      </div>
      <ErrorNotice error={setStatus.error} />
      <ConfirmDialog
        open={confirm}
        title="Go live without content?"
        confirmLabel="Go live anyway"
        busy={setStatus.isPending}
        onCancel={() => setConfirm(false)}
        onConfirm={() => setStatus.mutate('live')}
      >
        <p>
          This bot has no content ready yet, so it will answer “I don't know yet” and share your
          contact. Add content first for useful answers.
        </p>
      </ConfirmDialog>
    </section>
  );
}

function TelegramCard(props: { bot: Bot; channel: Channel | undefined; canConnect: boolean }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const [disconnecting, setDisconnecting] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['channels', props.bot.id] });
    void queryClient.invalidateQueries({ queryKey: ['bots'] });
  };
  const connect = useMutation({
    mutationFn: (value: string) =>
      post<{ username: string; link: string }>(`/api/bots/${props.bot.id}/channels/telegram`, {
        token: value,
      }),
    onSuccess: refresh,
    // Whatever happened, the token leaves the page: it is never kept or shown again.
    onSettled: () => setToken(''),
  });
  const disconnect = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${props.bot.id}/channels/${id}`),
    onSuccess: () => {
      setDisconnecting(false);
      refresh();
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    setToken('');
    connect.mutate(value);
  };
  const channel = props.channel;

  return (
    <section className="card" data-testid="telegram-card">
      <h2>Telegram</h2>
      {channel ? (
        <>
          <p className="row">
            <Badge tone={channel.status === 'active' ? 'ok' : 'bad'}>
              {channel.status === 'active' ? 'Connected' : channel.status}
            </Badge>
            <strong>{channel.displayName}</strong>
            <a
              href={`https://t.me/${channel.displayName.replace(/^@/, '')}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open in Telegram
            </a>
          </p>
          {channel.lastError ? <div className="notice warn">{channel.lastError}</div> : null}
          {props.bot.status !== 'live' ? (
            <div className="notice warn">The bot is not live yet: go live above to answer.</div>
          ) : null}
          {props.canConnect ? (
            <button type="button" className="secondary" onClick={() => setDisconnecting(true)}>
              Disconnect
            </button>
          ) : null}
        </>
      ) : props.canConnect ? (
        <>
          <p className="muted">About two minutes. Each Replyo bot gets its own Telegram bot.</p>
          <ol className="steps">
            <li>
              In Telegram, open{' '}
              <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">
                @BotFather
              </a>{' '}
              and send <code>/newbot</code>. Pick a name, then a username ending in “bot”.
            </li>
            <li>
              Send <code>/setjoingroups</code>, choose your bot, then <strong>Disable</strong>: the
              bot works in private chats only.
            </li>
            <li>
              In your bot's settings in @BotFather, set its privacy policy to this link:{' '}
              <code>{props.bot.privacyUrl}</code> <CopyButton value={props.bot.privacyUrl} />
            </li>
            <li>Copy the token BotFather gives you, paste it here, and connect.</li>
          </ol>
          <form onSubmit={submit}>
            <ErrorNotice error={connect.error} />
            <Field
              label="Bot token"
              hint="Used once to connect, then kept encrypted. Replyo never shows it again."
            >
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="123456789:AA…"
              />
            </Field>
            <button type="submit" disabled={connect.isPending}>
              {connect.isPending ? 'Checking the token…' : 'Connect Telegram'}
            </button>
          </form>
        </>
      ) : (
        <p className="muted">Not connected. Only owners can connect channels.</p>
      )}
      {connect.data ? (
        <div className="notice ok" role="status">
          Connected @{connect.data.username}. Replyo checked the token, set the bot's commands and
          profile, and started listening.
        </div>
      ) : null}
      <ErrorNotice error={disconnect.error} />
      <ConfirmDialog
        open={disconnecting}
        title="Disconnect Telegram?"
        confirmLabel="Disconnect"
        danger
        busy={disconnect.isPending}
        onCancel={() => setDisconnecting(false)}
        onConfirm={() => channel && disconnect.mutate(channel.id)}
      >
        <p>The bot stops answering on Telegram at once. Its chats stay in Conversations.</p>
      </ConfirmDialog>
    </section>
  );
}

interface WhatsAppConnected {
  displayPhone: string;
  verifiedName: string;
  webhookUrl: string;
  verifyToken: string;
}

/** Bring-your-own WhatsApp (D-029): never for start-from-scratch bots (Meta's rule, D-050). */
function WhatsAppCard(props: { bot: Bot; channel: Channel | undefined; canConnect: boolean }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    phoneNumberId: '',
    wabaId: '',
    accessToken: '',
    appSecret: '',
  });
  const [disconnecting, setDisconnecting] = useState(false);
  const connect = useMutation({
    mutationFn: () => post<WhatsAppConnected>(`/api/bots/${props.bot.id}/channels/whatsapp`, form),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['channels', props.bot.id] });
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
    },
    onSettled: () => setForm((f) => ({ ...f, accessToken: '', appSecret: '' })),
  });
  const disconnect = useMutation({
    mutationFn: (id: string) => del(`/api/bots/${props.bot.id}/channels/${id}`),
    onSuccess: () => {
      setDisconnecting(false);
      void queryClient.invalidateQueries({ queryKey: ['channels', props.bot.id] });
    },
  });

  if (props.bot.template === 'custom') {
    return (
      <section className="card placeholder">
        <h2>WhatsApp</h2>
        <p>
          Start-from-scratch bots can't use WhatsApp: Meta only allows bots about your own business
          there. Change the type in Settings to connect one.
        </p>
      </section>
    );
  }
  const result = connect.data;
  return (
    <section className="card" data-testid="whatsapp-card">
      <h2>WhatsApp</h2>
      {result ? (
        <div className="notice ok" role="status">
          <p>
            Connected {result.displayPhone} ({result.verifiedName}). In your Meta app's webhook
            settings, use the URL and verify token below, and subscribe to “messages”.{' '}
            <strong>Copy the verify token now: it is not shown again.</strong>
          </p>
          <p className="row">
            URL: <code>{result.webhookUrl}</code> <CopyButton value={result.webhookUrl} />
          </p>
          <p className="row">
            Verify token: <code>{result.verifyToken}</code>{' '}
            <CopyButton value={result.verifyToken} />
          </p>
        </div>
      ) : null}
      {props.channel ? (
        <>
          <p className="row">
            <Badge tone={props.channel.status === 'active' ? 'ok' : 'bad'}>
              {props.channel.status === 'active' ? 'Connected' : props.channel.status}
            </Badge>
            <strong>{props.channel.displayName}</strong>
          </p>
          {props.canConnect ? (
            <button type="button" className="secondary" onClick={() => setDisconnecting(true)}>
              Disconnect
            </button>
          ) : null}
        </>
      ) : props.canConnect ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            connect.mutate();
          }}
        >
          <p className="muted">
            Use your own Meta app (WhatsApp Cloud API). Find these in the app's WhatsApp → API setup
            page.
          </p>
          <ErrorNotice error={connect.error} />
          <Field label="Phone number ID">
            <input
              type="text"
              inputMode="numeric"
              required
              value={form.phoneNumberId}
              onChange={(e) => setForm({ ...form, phoneNumberId: e.target.value })}
            />
          </Field>
          <Field label="WhatsApp Business Account ID">
            <input
              type="text"
              inputMode="numeric"
              required
              value={form.wabaId}
              onChange={(e) => setForm({ ...form, wabaId: e.target.value })}
            />
          </Field>
          <Field
            label="Access token"
            hint="A permanent system-user token. Kept encrypted, never shown again."
          >
            <input
              type="password"
              autoComplete="off"
              required
              value={form.accessToken}
              onChange={(e) => setForm({ ...form, accessToken: e.target.value })}
            />
          </Field>
          <Field label="App secret" hint="Proves each webhook came from your Meta app.">
            <input
              type="password"
              autoComplete="off"
              required
              value={form.appSecret}
              onChange={(e) => setForm({ ...form, appSecret: e.target.value })}
            />
          </Field>
          <button type="submit" disabled={connect.isPending}>
            {connect.isPending ? 'Checking with Meta…' : 'Connect WhatsApp'}
          </button>
        </form>
      ) : (
        <p className="muted">Not connected. Only owners can connect channels.</p>
      )}
      <ErrorNotice error={disconnect.error} />
      <ConfirmDialog
        open={disconnecting}
        title="Disconnect WhatsApp?"
        confirmLabel="Disconnect"
        danger
        busy={disconnect.isPending}
        onCancel={() => setDisconnecting(false)}
        onConfirm={() => props.channel && disconnect.mutate(props.channel.id)}
      >
        <p>The bot stops answering on WhatsApp at once. Its chats stay in Conversations.</p>
      </ConfirmDialog>
    </section>
  );
}
