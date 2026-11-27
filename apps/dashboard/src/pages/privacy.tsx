import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  Clock,
  Download,
  FileText,
  ShieldCheck,
  ShieldX,
  SlidersHorizontal,
  Trash,
  Users,
} from 'lucide-react';
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ApiError, get, post } from '../api';
import { channelLabel, when } from '../format';
import { useCan } from '../session';
import type { ChannelType, ConversationDetail } from '../types';
import { ConfirmDialog, ErrorNotice, Loading } from '../ui';
import { AuthCard } from './sign-up';
import '../styles/auth.css';

/**
 * A person's data rights from the dashboard (SECURITY.md §7.3): export what Replyo holds about
 * them (EC-J09), or delete it on their behalf. Owners and admins only.
 */
export function ContactPrivacy(props: { conversation: ConversationDetail }) {
  const can = useCan();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const contact = props.conversation.contact;

  const download = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/contacts/${contact.id}/export`, { credentials: 'same-origin' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
        throw new ApiError(res.status, body.error ?? 'error', body.message ?? 'The export failed.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `replyo-data-${contact.id}.json`;
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  const erase = useMutation({
    mutationFn: () =>
      post<{ requestId: string; alsoErases: number }>(`/api/contacts/${contact.id}/erase`),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ['conversations'] });
    },
  });

  if (!can('privacy:manage')) return null;
  const name = contact.displayName ?? contact.username ?? 'this person';
  return (
    <section className="card">
      <h2>Their data</h2>
      <p className="muted small">
        First seen {when(contact.firstSeenAt)}
        {contact.aiConsentAt ? ` · agreed to AI answers ${when(contact.aiConsentAt)}` : ''}
        {contact.optedOutAt ? ` · opted out ${when(contact.optedOutAt)}` : ''}
      </p>
      {/* A failed deletion is told inside its dialog, where the person is looking. */}
      <ErrorNotice error={download.error} />
      {erase.isSuccess ? (
        <div className="notice ok" role="status">
          Deletion requested. It happens within minutes; the audit log shows when it's done.
          {erase.data.alsoErases > 0
            ? ' Their chats on other apps with the same verified phone or email go too.'
            : ''}
        </div>
      ) : (
        <div className="row" style={{ gap: '0.5rem' }}>
          <button
            type="button"
            className="secondary small"
            disabled={download.isPending}
            onClick={() => download.mutate()}
          >
            <Download aria-hidden="true" />
            {download.isPending ? 'Preparing…' : 'Export their data'}
          </button>
          <button
            type="button"
            className="secondary danger small"
            onClick={() => setConfirming(true)}
          >
            <Trash aria-hidden="true" />
            Delete their data
          </button>
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        title={`Delete everything about ${name}?`}
        confirmLabel="Delete their data"
        typeToConfirm="delete"
        danger
        busy={erase.isPending}
        error={erase.error}
        onCancel={() => setConfirming(false)}
        onConfirm={() => erase.mutate()}
      >
        <p>
          Their messages, details and this conversation are deleted for good, within minutes. If
          they opted out, that is still honoured. This can't be undone.
        </p>
        <p className="muted small">
          Do this when they ask you, for example on the phone. In a chat they can ask themselves:
          /delete_my_data on Telegram, or “delete my data” on WhatsApp.
        </p>
      </ConfirmDialog>
      {erase.isSuccess ? (
        <button type="button" className="link" onClick={() => void navigate('/conversations')}>
          Back to conversations
        </button>
      ) : null}
    </section>
  );
}

interface Facts {
  bot: string;
  business: string;
  description: string | null;
  contact: string | null;
  handoff: boolean;
  healthTopics: boolean;
  channels: ChannelType[];
  retentionMonths: number;
  updatedAt: string;
}

/**
 * Each bot's privacy notice (D-037, EC-J14, D-077): public, linked from Telegram's bot profile,
 * the first message people see and /privacy. Written from what the bot really does.
 */
export function PrivacyPage() {
  const { handle } = useParams();
  const facts = useQuery({
    queryKey: ['privacy', handle],
    queryFn: () => get<Facts>(`/api/public/bots/${encodeURIComponent(handle ?? '')}/privacy`),
    retry: false,
  });
  if (facts.isPending) {
    return (
      <main className="auth-doc">
        <div className="auth-doc-body">
          <Loading what="the privacy notice" />
        </div>
      </main>
    );
  }
  if (facts.error) {
    return (
      <AuthCard title="Privacy notice" icon={ShieldX} tone="warn">
        <p className="auth-note">There is no bot here. Check the link you were given.</p>
      </AuthCard>
    );
  }
  const f = facts.data;
  const apps = f.channels.filter((c) => c !== 'web').map(channelLabel);
  // A chat on a website (Phase 3): no app in between, and the browser keeps a little.
  const web = f.channels.includes('web');
  return (
    <main className="auth-doc">
      <article className="auth-doc-body">
        <header className="auth-doc-head">
          <p className="auth-eyebrow">
            <ShieldCheck aria-hidden="true" />
            Privacy notice
          </p>
          <h1>
            {f.bot} — {f.business}
          </h1>
          {f.description ? <p className="auth-doc-lede">{f.description}</p> : null}
        </header>

        <section>
          <h2>
            <Bot aria-hidden="true" />
            Who answers you
          </h2>
          <p>
            {f.bot} is an automated assistant for {f.business}. It uses AI to answer from{' '}
            {f.business}'s own information.
            {f.handoff ? ` A person from ${f.business} can take over at any time.` : ''}
          </p>
          {f.healthTopics ? (
            <p>It never diagnoses or suggests medicine or doses: for that, please see a doctor.</p>
          ) : null}
        </section>

        <section>
          <h2>
            <FileText aria-hidden="true" />
            What is collected, and why
          </h2>
          <ul>
            <li>The messages you send and the replies you get, to answer you.</li>
            <li>
              Your name and username on the app you use{apps.length ? ` (${apps.join(', ')})` : ''},
              and your language, to talk to you properly.
            </li>
            <li>
              Your phone number on WhatsApp (it is your WhatsApp ID); on Telegram, only if you
              choose to share it.
            </li>
            {web ? (
              <li>
                In a website's chat: a random visitor ID and a session kept in your browser and, if
                you are logged in to that website, the name, email or phone number it vouches for.
                Your IP address is kept only as a scrambled code, for at most a day, to stop abuse.
              </li>
            ) : null}
            <li>When you agreed to AI answers, and whether you turned them off.</li>
          </ul>
          <p>
            Nothing is used for advertising, profiling or training AI models. Card numbers are
            removed before anything is stored.
          </p>
        </section>

        <section>
          <h2>
            <Users aria-hidden="true" />
            Who else handles it
          </h2>
          <p>
            {f.business} decides how your data is used; Replyo, the service behind this assistant,
            stores and processes it for them. Your messages pass through the app you chose (Telegram
            or WhatsApp){web ? '; a chat on a website comes straight to Replyo' : ''}. To write an
            answer, the text of your messages is sent to an AI provider, which may process it
            outside India; it is not used to train their models.
          </p>
        </section>

        <section>
          <h2>
            <Clock aria-hidden="true" />
            How long it is kept
          </h2>
          <p>
            Chats are kept for {f.retentionMonths} months after your last message, then deleted
            automatically. Technical copies of incoming messages are deleted after 14 days.
          </p>
        </section>

        <section>
          <h2>
            <SlidersHorizontal aria-hidden="true" />
            Your choices
          </h2>
          <ul>
            <li>
              <strong>Stop automated replies:</strong> send /stop on Telegram, or STOP on WhatsApp
              {web ? ' or in a website’s chat' : ''}. Send /start or START to turn them back on.
            </li>
            <li>
              <strong>Delete your data:</strong> send /delete_my_data on Telegram, or “delete my
              data” on WhatsApp{web ? ' or in a website’s chat' : ''}, and confirm. Everything is
              deleted within minutes (at most 72 hours).
            </li>
            <li>
              <strong>See your data, or correct it:</strong>{' '}
              {f.contact ? `contact ${f.business}: ${f.contact}.` : `ask ${f.business}.`}
            </li>
          </ul>
        </section>

        <p className="auth-doc-foot">Last updated {when(f.updatedAt)}.</p>
      </article>
    </main>
  );
}
