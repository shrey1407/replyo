import type { ChannelType, Source, Template } from './types';

export const TEMPLATES: { value: Template; label: string; description: string }[] = [
  {
    value: 'qa',
    label: 'Q&A bot',
    description: 'Answers questions from your content, and says when it doesn’t know.',
  },
  {
    value: 'support',
    label: 'Customer care',
    description: 'Answers from your content and can hand the chat to your team.',
  },
  {
    value: 'leads',
    label: 'Lead capture',
    description: 'Answers questions and collects names and phone numbers, with consent.',
  },
  {
    value: 'custom',
    label: 'Start from scratch',
    description: 'Your own instructions; may use general knowledge. Not for WhatsApp.',
  },
];

export const templateLabel = (t: Template) => TEMPLATES.find((x) => x.value === t)?.label ?? t;

const CHANNEL_LABELS: Record<ChannelType, string> = {
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  web: 'Web chat',
};
export const channelLabel = (type: ChannelType) => CHANNEL_LABELS[type];
/** "Telegram @shop_bot", "WhatsApp +91…"; the web chat has no name of its own. */
export const channelName = (c: { type: ChannelType; displayName: string }) =>
  c.type === 'web' ? CHANNEL_LABELS.web : `${CHANNEL_LABELS[c.type]} ${c.displayName}`;

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const when = (iso: string | null | undefined) =>
  iso ? dateTime.format(new Date(iso)) : '—';

/** Millionths of a US dollar, as dollars. */
export const usd = (micro: number) =>
  `$${(micro / 1_000_000).toFixed(micro !== 0 && micro < 10_000 ? 4 : 2)}`;

export function sourceStatus(source: Source): { label: string; tone: string } {
  switch (source.status) {
    case 'pending':
      return { label: 'Waiting to be read', tone: 'warn' };
    case 'processing':
      return { label: 'Reading…', tone: 'accent' };
    case 'ready': {
      const pieces = source.stats.chunks ?? 0;
      return { label: `Ready · ${pieces} ${pieces === 1 ? 'piece' : 'pieces'}`, tone: 'ok' };
    }
    case 'failed':
      return { label: 'Failed', tone: 'bad' };
  }
}

export const KIND_LABELS: Record<Source['kind'], string> = {
  text: 'Text',
  faq: 'Q&A pairs',
  file: 'File',
  website: 'Website',
};

/** A page of a website as people know it: its path ("/offers"), or the address as it is. */
export function pagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/**
 * Our own replies are stored as Telegram HTML (bold, links). The dashboard shows them as plain
 * text: an inert parser (no scripts, no loading) only reads the text out, never renders HTML.
 */
export function plainText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent ?? '';
}

const ACTION_WORDS: Record<string, string> = {
  'account.created': 'started the account',
  'account.updated': 'changed the account settings',
  'account.exported': 'exported everything',
  'account.close_scheduled': 'set the account to be deleted',
  'account.kept': 'kept the account (deletion called off)',
  'account.suspended': 'paused the account',
  'account.unsuspended': 'unpaused the account',
  'billing.plan_changed': 'switched plans',
  'billing.cancelled': 'cancelled the plan',
  'member.invited': 'invited someone',
  'member.joined': 'joined the account',
  'member.role_changed': 'changed a role',
  'member.removed': 'removed someone',
  'invitation.revoked': 'cancelled an invitation',
  'bot.created': 'created a bot',
  'bot.updated': 'changed a bot',
  'bot.deleted': 'deleted a bot',
  'content.added': 'added content',
  'content.resynced': 'asked to read content again',
  'content.removed': 'removed content',
  'gap.answered': 'answered a question from the gap list',
  'gap.dismissed': 'dismissed a question from the gap list',
  'channel.connected': 'connected a channel',
  'channel.disconnected': 'disconnected a channel',
  'contact.exported': "exported a person's data",
  'contact.erase_requested': "asked to delete a person's data",
  'contact.erased': "deleted a person's data",
  'web.updated': 'changed where a bot can chat on the web',
  'api_key.created': 'created an API key',
  'api_key.revoked': 'revoked an API key',
  'identity_secret.rotated': 'made a new identity secret',
  'saved_reply.created': 'added a saved reply',
  'saved_reply.updated': 'changed a saved reply',
  'saved_reply.deleted': 'deleted a saved reply',
};
export const actionWords = (action: string) => ACTION_WORDS[action] ?? action;

/** A circle with initials, in the bot's colour — or its picture. */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join('') || '?';
