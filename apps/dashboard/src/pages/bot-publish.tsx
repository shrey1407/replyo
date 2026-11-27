import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleCheck,
  CircleDashed,
  CirclePause,
  ExternalLink,
  MessageCircle,
  Pause,
  Plug,
  Radio,
  Rocket,
  Send,
  ShieldCheck,
  TriangleExclamationPoint,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { del, get, patch, post } from '../api';
import { useCan } from '../session';
import type { Bot, Channel, Source } from '../types';
import { Badge, ConfirmDialog, ErrorNotice, Field, Loading } from '../ui';
import { CardHead, CopyValue, useBot, useBotId } from './bot';

/**
 * Tokens and IDs from Telegram and Meta, not a sign-in: browsers and password managers mistook
 * these boxes for a login form and filled in the person's own email and password. new-password
 * stops the saved password being offered; the data-* flags quiet 1Password, LastPass, Bitwarden.
 */
const NOT_A_LOGIN = {
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-bwignore': 'true',
  'data-form-type': 'other',
} as const;
import { STATUS_LABEL, STATUS_TONE } from './bots';
import { TestChat, WebPublish } from './bot-web';

/**
 * Publish: try the bot, switch it on, and put it where people are: a website, its link, an
 * app (bot-web.tsx), Telegram and WhatsApp.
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
  const canTest = can('bots:write');
  return (
    <div className="builder-publish">
      <GoLive bot={b} canChange={can('bots:write')} />

      <div className={`builder-publish-grid${canTest ? '' : ' solo'}`}>
        {canTest ? (
          <div className="builder-publish-side">
            <TestChat bot={b} />
          </div>
        ) : null}
        <div className="builder-publish-main">
          {/* The link and the website need no outside account, so they come first. */}
          <WebPublish bot={b} canManage={can('channels:manage')} />

          <TelegramCard bot={b} channel={telegram} canConnect={can('channels:manage')} />
          <WhatsAppCard bot={b} channel={whatsapp} canConnect={can('channels:manage')} />

          <section className="card">
            <CardHead
              icon={ShieldCheck}
              title="Privacy notice"
              description="Every bot has its own privacy page. It is linked from the first message people see, and Telegram asks you to set it in @BotFather."
            />
            <div className="builder-code-row">
              <code className="builder-url">{b.privacyUrl}</code>
              <CopyValue value={b.privacyUrl} />
              <a
                className="button secondary small"
                href={b.privacyUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink aria-hidden="true" />
                Open
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

const STATUS_ICONS: Record<Bot['status'], LucideIcon> = {
  live: Radio,
  draft: CircleDashed,
  paused: CirclePause,
};

/** Draft → live: a draft saves messages but doesn't answer. Warns when there's no content. */
function GoLive(props: { bot: Bot; canChange: boolean }) {
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [pausing, setPausing] = useState(false);
  const sources = useQuery({
    queryKey: ['sources', props.bot.id],
    queryFn: () => get<{ sources: Source[] }>(`/api/bots/${props.bot.id}/sources`),
    enabled: props.canChange,
  });
  const setStatus = useMutation({
    mutationFn: (status: Bot['status']) => patch<Bot>(`/api/bots/${props.bot.id}`, { status }),
    onSuccess: (next) => {
      setConfirm(false);
      setPausing(false);
      queryClient.setQueryData(['bot', props.bot.id], next);
      void queryClient.invalidateQueries({ queryKey: ['bots'] });
    },
  });
  const ready = sources.data?.sources.some((s) => s.status === 'ready') ?? false;
  const status = props.bot.status;
  const live = status === 'live';
  const Icon = STATUS_ICONS[status];
  const tone = STATUS_TONE[status];
  return (
    <section className="card" data-testid="go-live">
      <div className="builder-status">
        <span className={`builder-status-icon ${tone}`} aria-hidden="true">
          <Icon />
        </span>
        <div className="builder-status-text">
          <div className="builder-status-line">
            <h2>Status</h2>
            <Badge tone={tone}>
              <span className="builder-dot" aria-hidden="true" />
              {STATUS_LABEL[status]}
            </Badge>
          </div>
          <p>
            {live
              ? 'The bot answers everywhere it is connected.'
              : 'Messages are saved, but the bot does not answer until it goes live.'}
          </p>
        </div>
        {props.canChange ? (
          live ? (
            <button
              type="button"
              className="secondary"
              disabled={setStatus.isPending}
              onClick={() => {
                setStatus.reset();
                setPausing(true);
              }}
            >
              <Pause aria-hidden="true" />
              Pause
            </button>
          ) : (
            <button
              type="button"
              disabled={setStatus.isPending}
              onClick={() => {
                setStatus.reset();
                if (ready) setStatus.mutate('live');
                else setConfirm(true);
              }}
            >
              <Rocket aria-hidden="true" />
              Go live
            </button>
          )
        ) : null}
      </div>
      {confirm || pausing ? null : <ErrorNotice error={setStatus.error} />}
      <ConfirmDialog
        open={confirm}
        title="Go live without content?"
        confirmLabel="Go live anyway"
        busy={setStatus.isPending}
        error={setStatus.error}
        onCancel={() => setConfirm(false)}
        onConfirm={() => setStatus.mutate('live')}
      >
        <p>
          This bot has no content ready yet, so it will answer “I don't know yet” and share your
          contact. Add content first for useful answers.
        </p>
      </ConfirmDialog>
      <ConfirmDialog
        open={pausing}
        title="Pause this bot?"
        confirmLabel="Pause"
        busy={setStatus.isPending}
        error={setStatus.error}
        onCancel={() => setPausing(false)}
        onConfirm={() => setStatus.mutate('paused')}
      >
        <p>
          It stops answering everywhere at once. Messages are still saved, and you can go live again
          whenever you like.
        </p>
      </ConfirmDialog>
    </section>
  );
}

const CHANNEL_STATUS: Record<Channel['status'], { label: string; tone: string }> = {
  active: { label: 'Connected', tone: 'ok' },
  paused: { label: 'Paused', tone: 'warn' },
  error: { label: 'Has a problem', tone: 'bad' },
  disconnected: { label: 'Disconnected', tone: 'bad' },
};

/** A channel's state in words: connected, paused, a problem — or not connected yet. */
function ChannelBadge(props: { channel: Channel | undefined }) {
  if (!props.channel) return <Badge>Not connected</Badge>;
  const status = CHANNEL_STATUS[props.channel.status];
  return <Badge tone={status.tone}>{status.label}</Badge>;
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
      // The "Connected @…" note is about a connection that no longer exists.
      connect.reset();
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
      <CardHead
        icon={Send}
        title="Telegram"
        description="Each Replyo bot gets its own Telegram bot that people can message."
        actions={<ChannelBadge channel={channel} />}
      />
      {connect.data ? (
        <div className="notice ok builder-notice" role="status">
          <CircleCheck aria-hidden="true" />
          <span className="builder-notice-body">
            Connected @{connect.data.username}. Replyo checked the token, set the bot's commands and
            profile, and started listening.
          </span>
        </div>
      ) : null}
      {channel ? (
        <>
          <div className="builder-account">
            <span className="builder-account-name">
              <Send aria-hidden="true" />
              {channel.displayName}
            </span>
            <a
              className="button secondary small"
              href={`https://t.me/${channel.displayName.replace(/^@/, '')}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink aria-hidden="true" />
              Open in Telegram
            </a>
            {props.canConnect ? (
              <button
                type="button"
                className="danger small"
                onClick={() => {
                  disconnect.reset();
                  setDisconnecting(true);
                }}
              >
                <Unplug aria-hidden="true" />
                Disconnect
              </button>
            ) : null}
          </div>
          {channel.lastError ? (
            <div className="notice warn builder-notice">
              <TriangleExclamationPoint aria-hidden="true" />
              <span className="builder-notice-body">{channel.lastError}</span>
            </div>
          ) : null}
          {props.bot.status !== 'live' ? (
            <div className="notice warn builder-notice">
              <TriangleExclamationPoint aria-hidden="true" />
              <span className="builder-notice-body">
                The bot is not live yet: go live above to answer.
              </span>
            </div>
          ) : null}
        </>
      ) : props.canConnect ? (
        <>
          <p className="muted small">About two minutes, in four steps.</p>
          <ol className="builder-steps" role="list">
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
              In your bot's settings in @BotFather, set its privacy policy to this link:
              <div className="builder-code-row">
                <code className="builder-url">{props.bot.privacyUrl}</code>
                <CopyValue value={props.bot.privacyUrl} />
              </div>
            </li>
            <li>Copy the token BotFather gives you, paste it here, and connect.</li>
          </ol>
          <form onSubmit={submit} className="builder-connect">
            <Field
              label="Bot token"
              hint="Used once to connect, then kept encrypted. Replyo never shows it again."
            >
              <input
                type="password"
                autoComplete="new-password"
                {...NOT_A_LOGIN}
                spellCheck={false}
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="123456789:AA…"
              />
            </Field>
            <ErrorNotice error={connect.error} />
            <button type="submit" disabled={connect.isPending}>
              <Plug aria-hidden="true" />
              {connect.isPending ? 'Checking the token…' : 'Connect Telegram'}
            </button>
          </form>
        </>
      ) : (
        <p className="muted">Not connected. Only owners can connect channels.</p>
      )}
      <ConfirmDialog
        open={disconnecting}
        title="Disconnect Telegram?"
        confirmLabel="Disconnect"
        danger
        busy={disconnect.isPending}
        error={disconnect.error}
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
  const [settingUp, setSettingUp] = useState(false);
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
      // The webhook details were for the connection that just ended.
      connect.reset();
      void queryClient.invalidateQueries({ queryKey: ['channels', props.bot.id] });
    },
  });

  if (props.bot.template === 'custom') {
    return (
      <section className="card placeholder">
        <CardHead
          icon={MessageCircle}
          tone="muted"
          title="WhatsApp"
          description="Start-from-scratch bots can't use WhatsApp: Meta only allows bots about your own business there. Change the type in Settings to connect one."
          actions={<Badge>Not available</Badge>}
        />
      </section>
    );
  }
  const result = connect.data;
  return (
    <section className="card" data-testid="whatsapp-card">
      <CardHead
        icon={MessageCircle}
        title="WhatsApp"
        description="Your own WhatsApp Business number, through your own Meta app."
        actions={<ChannelBadge channel={props.channel} />}
      />
      {result ? (
        <div className="notice ok builder-notice" role="status">
          <CircleCheck aria-hidden="true" />
          <div className="builder-notice-body">
            <p>
              Connected {result.displayPhone} ({result.verifiedName}). In your Meta app's webhook
              settings, use the URL and verify token below, and subscribe to “messages”.{' '}
              <strong>Copy the verify token now: it is not shown again.</strong>
            </p>
            <dl className="builder-kv">
              <dt>URL</dt>
              <dd>
                <code className="builder-url">{result.webhookUrl}</code>
              </dd>
              <dd>
                <CopyValue value={result.webhookUrl} />
              </dd>
              <dt>Verify token</dt>
              <dd>
                <code className="builder-url">{result.verifyToken}</code>
              </dd>
              <dd>
                <CopyValue value={result.verifyToken} />
              </dd>
            </dl>
          </div>
        </div>
      ) : null}
      {props.channel ? (
        <div className="builder-account">
          <span className="builder-account-name">
            <MessageCircle aria-hidden="true" />
            {props.channel.displayName}
          </span>
          {props.canConnect ? (
            <button
              type="button"
              className="danger small"
              onClick={() => {
                disconnect.reset();
                setDisconnecting(true);
              }}
            >
              <Unplug aria-hidden="true" />
              Disconnect
            </button>
          ) : null}
        </div>
      ) : props.canConnect && !settingUp ? (
        <div className="builder-collapsed">
          <p className="muted small">
            Needs a verified Meta business and a WhatsApp Cloud API app of your own. Most people
            start with the link, the website and Telegram.
          </p>
          <button type="button" className="secondary" onClick={() => setSettingUp(true)}>
            <Plug aria-hidden="true" />
            Set up WhatsApp
          </button>
        </div>
      ) : props.canConnect ? (
        <form
          className="builder-connect"
          onSubmit={(e) => {
            e.preventDefault();
            connect.mutate();
          }}
        >
          <p className="muted small">
            Use your own Meta app (WhatsApp Cloud API). Find these in the app's WhatsApp → API setup
            page.
          </p>
          <div className="builder-field-grid">
            <Field label="Phone number ID">
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                {...NOT_A_LOGIN}
                required
                value={form.phoneNumberId}
                onChange={(e) => setForm({ ...form, phoneNumberId: e.target.value })}
              />
            </Field>
            <Field label="WhatsApp Business Account ID">
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                {...NOT_A_LOGIN}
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
                autoComplete="new-password"
                {...NOT_A_LOGIN}
                required
                value={form.accessToken}
                onChange={(e) => setForm({ ...form, accessToken: e.target.value })}
              />
            </Field>
            <Field label="App secret" hint="Proves each webhook came from your Meta app.">
              <input
                type="password"
                autoComplete="new-password"
                {...NOT_A_LOGIN}
                required
                value={form.appSecret}
                onChange={(e) => setForm({ ...form, appSecret: e.target.value })}
              />
            </Field>
          </div>
          <ErrorNotice error={connect.error} />
          <div className="row">
            <button type="submit" disabled={connect.isPending}>
              <Plug aria-hidden="true" />
              {connect.isPending ? 'Checking with Meta…' : 'Connect WhatsApp'}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={connect.isPending}
              onClick={() => {
                setSettingUp(false);
                setForm({ phoneNumberId: '', wabaId: '', accessToken: '', appSecret: '' });
                connect.reset();
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <p className="muted">Not connected. Only owners can connect channels.</p>
      )}
      <ConfirmDialog
        open={disconnecting}
        title="Disconnect WhatsApp?"
        confirmLabel="Disconnect"
        danger
        busy={disconnect.isPending}
        error={disconnect.error}
        onCancel={() => setDisconnecting(false)}
        onConfirm={() => props.channel && disconnect.mutate(props.channel.id)}
      >
        <p>The bot stops answering on WhatsApp at once. Its chats stay in Conversations.</p>
      </ConfirmDialog>
    </section>
  );
}
