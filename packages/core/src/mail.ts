import nodemailer from 'nodemailer';

/**
 * Email to the people who use the dashboard: invitations and password resets. SMTP — Mailpit
 * locally, Amazon SES in production (Phase 7). Customers never get email from here.
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
  close(): Promise<void>;
}

export function createSmtpMailer(options: { smtpUrl: string; from: string }): Mailer {
  const url = new URL(options.smtpUrl);
  const secure = url.protocol === 'smtps:';
  const transport = nodemailer.createTransport({
    host: url.hostname,
    port: Number(url.port) || (secure ? 465 : 587),
    secure,
    ...(url.username
      ? {
          auth: {
            user: decodeURIComponent(url.username),
            pass: decodeURIComponent(url.password),
          },
        }
      : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return {
    async send(message) {
      await transport.sendMail({ from: options.from, ...message });
    },
    close() {
      transport.close();
      return Promise.resolve();
    },
  };
}

/** For tests: keeps what would have been sent. */
export function createMemoryMailer(): Mailer & { sent: MailMessage[] } {
  const sent: MailMessage[] = [];
  return {
    sent,
    send(message) {
      sent.push(message);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** One plain layout; every value we didn't write is escaped. */
function layout(paragraphs: string[], link: { label: string; url: string }): string {
  return [
    '<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1f2933">',
    ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    `<p><a href="${escapeHtml(link.url)}" style="background:#4f46e5;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${escapeHtml(link.label)}</a></p>`,
    `<p style="color:#52606d;font-size:13px">Or open this link: ${escapeHtml(link.url)}</p>`,
    '</body></html>',
  ].join('');
}

const ROLE_WORDS = { owner: 'an owner', admin: 'an admin', agent: 'an agent' } as const;

export function invitationEmail(input: {
  to: string;
  accountName: string;
  role: keyof typeof ROLE_WORDS;
  inviterName: string | null;
  link: string;
  expiresAt: Date;
}): MailMessage {
  const who = input.inviterName ? `${input.inviterName} invited you` : 'You are invited';
  const lines = [
    `${who} to join ${input.accountName} on Replyo as ${ROLE_WORDS[input.role]}.`,
    `The link works until ${input.expiresAt.toUTCString()}, once.`,
    "If you weren't expecting this, you can ignore this email.",
  ];
  return {
    to: input.to,
    subject: `Join ${input.accountName} on Replyo`,
    text: [...lines.slice(0, 1), '', input.link, '', ...lines.slice(1)].join('\n'),
    html: layout(lines, { label: 'Accept the invitation', url: input.link }),
  };
}

export function passwordResetEmail(input: { to: string; name: string; link: string }): MailMessage {
  const lines = [
    `Hi ${input.name}, someone asked to reset your Replyo password.`,
    'The link works for 30 minutes, once. Resetting signs you out everywhere.',
    "If it wasn't you, ignore this email: your password stays as it is.",
  ];
  return {
    to: input.to,
    subject: 'Reset your Replyo password',
    text: [...lines.slice(0, 1), '', input.link, '', ...lines.slice(1)].join('\n'),
    html: layout(lines, { label: 'Choose a new password', url: input.link }),
  };
}

/** Confirms a new address from open sign-up (Phase 6): the link works for a day. */
export function verifyEmailMessage(input: { to: string; name: string; link: string }): MailMessage {
  const lines = [
    `Hi ${input.name}, welcome to Replyo. Confirm this is your email address to finish signing up.`,
    'The link works for 24 hours.',
    "If you didn't sign up, ignore this email: no account is made without this step.",
  ];
  return {
    to: input.to,
    subject: 'Confirm your email for Replyo',
    text: [...lines.slice(0, 1), '', input.link, '', ...lines.slice(1)].join('\n'),
    html: layout(lines, { label: 'Confirm my email', url: input.link }),
  };
}

/**
 * Someone signed up with an address that already has an account. The form answers the same
 * either way (no account discovery), so the address's owner hears about it here instead.
 */
export function existingAccountMessage(input: {
  to: string;
  name: string;
  signInLink: string;
}): MailMessage {
  const lines = [
    `Hi ${input.name}, someone tried to sign up for Replyo with this email address, which already has an account.`,
    'If it was you, sign in instead (or use "Forgot your password?" on that page).',
    "If it wasn't you, you can ignore this email: nothing changed.",
  ];
  return {
    to: input.to,
    subject: 'You already have a Replyo account',
    text: [...lines.slice(0, 1), '', input.signInLink, '', ...lines.slice(1)].join('\n'),
    html: layout(lines, { label: 'Sign in', url: input.signInLink }),
  };
}

/**
 * Two-step sign-in was turned on or off (D-107). Sent either way: if it wasn't them, someone
 * has their password and is changing how they sign in.
 */
export function twoStepChangedMessage(input: {
  to: string;
  name: string;
  on: boolean;
  accountLink: string;
  /** Turned off by Replyo's operators, after the person lost their phone and codes (D-109). */
  bySupport?: boolean;
}): MailMessage {
  const lines = input.bySupport
    ? [
        `Hi ${input.name}, Replyo support turned off two-step sign-in for your Replyo sign-in, as you asked.`,
        'Signing in now needs only your password. Turn it on again from the Account page, with your new phone.',
        "If you didn't ask for this, reset your password now and reply to this email.",
      ]
    : input.on
      ? [
          `Hi ${input.name}, two-step sign-in is now on for your Replyo sign-in.`,
          'Each time you sign in, Replyo asks for a code from your authenticator app after your password. Keep your backup codes somewhere safe.',
          "If this wasn't you, reset your password now, then turn two-step sign-in off and on again.",
        ]
      : [
          `Hi ${input.name}, two-step sign-in was turned off for your Replyo sign-in.`,
          'Signing in now needs only your password.',
          "If this wasn't you, reset your password now and turn two-step sign-in back on.",
        ];
  return {
    to: input.to,
    subject: input.on ? 'Two-step sign-in is on' : 'Two-step sign-in was turned off',
    text: [...lines, '', input.accountLink].join('\n'),
    html: layout(lines, { label: 'Open your account', url: input.accountLink }),
  };
}

/** A plain message, with a link when there is one: what every account notice below shares. */
function notice(
  to: string,
  subject: string,
  lines: string[],
  link?: { label: string; url: string },
): MailMessage {
  return {
    to,
    subject,
    text: [...lines, ...(link ? ['', link.url] : [])].join('\n'),
    html: link
      ? layout(lines, link)
      : [
          '<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#1f2933">',
          ...lines.map((p) => `<p>${escapeHtml(p)}</p>`),
          '</body></html>',
        ].join(''),
  };
}

/** An owner set the account to be deleted (D-108): every owner hears, with the date. */
export function accountClosingMessage(input: {
  to: string;
  name: string;
  accountName: string;
  byName: string;
  closesAt: Date;
  accountLink: string;
}): MailMessage {
  return notice(
    input.to,
    `${input.accountName} will be deleted on ${input.closesAt.toUTCString()}`,
    [
      `Hi ${input.name}, ${input.byName} set the Replyo account ${input.accountName} to be deleted.`,
      `Its bots have stopped answering. On ${input.closesAt.toUTCString()} the account and everything in it — bots, content, chats, leads — will be deleted for good.`,
      'To keep it, open the Account page and choose "Keep this account" before then.',
    ],
    { label: 'Open the account', url: input.accountLink },
  );
}

export function accountKeptMessage(input: {
  to: string;
  name: string;
  accountName: string;
  byName: string;
  accountLink: string;
}): MailMessage {
  return notice(
    input.to,
    `${input.accountName} will not be deleted`,
    [
      `Hi ${input.name}, ${input.byName} called off the deletion of the Replyo account ${input.accountName}.`,
      'Its bots answer again.',
    ],
    { label: 'Open the account', url: input.accountLink },
  );
}

/** Sent by the nightly job once the account is gone; there is nothing left to link to. */
export function accountDeletedMessage(input: {
  to: string;
  name: string;
  accountName: string;
}): MailMessage {
  return notice(input.to, `${input.accountName} was deleted`, [
    `Hi ${input.name}, the Replyo account ${input.accountName} was deleted, as an owner asked 30 days ago.`,
    'Its bots, content, chats and everything else in it are gone. Your own sign-in still works, for any other account you are in.',
  ]);
}

/** Everything was exported (D-108): customers' data left Replyo, so every owner hears. */
export function accountExportedMessage(input: {
  to: string;
  name: string;
  accountName: string;
  byName: string;
  at: Date;
  accountLink: string;
}): MailMessage {
  return notice(
    input.to,
    `Everything in ${input.accountName} was exported`,
    [
      `Hi ${input.name}, ${input.byName} downloaded an export of everything in the Replyo account ${input.accountName} on ${input.at.toUTCString()}: bots, content, chats, customers and leads.`,
      "If that wasn't expected, check the account's audit log and talk to them.",
    ],
    { label: 'Open the account', url: input.accountLink },
  );
}

/** Replyo's operators paused or unpaused the account (D-109). */
export function accountPausedByReplyoMessage(input: {
  to: string;
  name: string;
  accountName: string;
  paused: boolean;
  reason: string;
  accountLink: string;
}): MailMessage {
  return notice(
    input.to,
    input.paused ? `Replyo paused ${input.accountName}` : `${input.accountName} is running again`,
    input.paused
      ? [
          `Hi ${input.name}, Replyo paused the account ${input.accountName}: its bots don't answer anyone for now.`,
          `The reason: ${input.reason}`,
          'You can still sign in, read everything and export it. Reply to this email to talk about it.',
        ]
      : [
          `Hi ${input.name}, Replyo unpaused the account ${input.accountName}: its bots answer again.`,
          `Note: ${input.reason}`,
        ],
    { label: 'Open the account', url: input.accountLink },
  );
}

const dollars = (micro: number) => `US$${(micro / 1_000_000).toFixed(2)}`;

/** A bot used 80 % or 100 % of today's AI budget (D-113). */
export function budgetAlertMessage(input: {
  to: string;
  name: string;
  botName: string;
  usedMicroUsd: number;
  budgetMicroUsd: number;
  threshold: 80 | 100;
}): MailMessage {
  const amounts = `${dollars(input.usedMicroUsd)} of its ${dollars(input.budgetMicroUsd)} daily AI budget`;
  return notice(
    input.to,
    input.threshold === 100
      ? `${input.botName} has used today's AI budget`
      : `${input.botName} has used 80% of today's AI budget`,
    input.threshold === 100
      ? [
          `Hi ${input.name}, ${input.botName} has used ${amounts}.`,
          "Until midnight it tells customers how to reach you instead of answering with the AI. You can raise the budget in the bot's settings.",
        ]
      : [
          `Hi ${input.name}, ${input.botName} has used ${amounts} today.`,
          "At 100% it stops answering with the AI until midnight. You can raise the budget in the bot's settings.",
        ],
  );
}

/** The account used 80 % or 100 % of its plan's AI replies this month (D-111, D-113). */
export function planRepliesAlertMessage(input: {
  to: string;
  name: string;
  accountName: string;
  planName: string;
  used: number;
  max: number;
  threshold: 80 | 100;
}): MailMessage {
  const count = `${input.used.toLocaleString('en-IN')} of the ${input.max.toLocaleString('en-IN')} AI replies`;
  return notice(
    input.to,
    input.threshold === 100
      ? `${input.accountName} has used this month's AI replies`
      : `${input.accountName} has used 80% of this month's AI replies`,
    input.threshold === 100
      ? [
          `Hi ${input.name}, ${input.accountName} has used ${count} on the ${input.planName} plan this month.`,
          'The bots stop answering with the AI until the 1st of next month; chats still reach your inbox. A bigger plan, on the Billing page, starts them again at once.',
        ]
      : [
          `Hi ${input.name}, ${input.accountName} has used ${count} on the ${input.planName} plan this month.`,
          'At 100% the bots stop answering with the AI until the 1st. A bigger plan is on the Billing page.',
        ],
  );
}

/**
 * Pages of a website a bot reads have disappeared: a read (the weekly one, or "Read again")
 * found them answering "not found". Told once per page; the bot has already stopped using
 * them, so there's nothing to undo, only something to know (a moved page, a broken link).
 */
export function pagesGoneMessage(input: {
  to: string;
  name: string;
  botName: string;
  /** The website as the Content page names it ("shop.example/help"). */
  site: string;
  /** Each page by its path ("/offers"), with the day it was found gone. */
  pages: { path: string; goneOn: string }[];
  /** Gone pages beyond the ones listed. */
  more?: number;
  /** The bot's Content page, when the worker knows where the dashboard is. */
  contentLink?: string;
}): MailMessage {
  const count = input.pages.length + (input.more ?? 0);
  const one = count === 1;
  return notice(
    input.to,
    `${input.botName}: ${one ? 'a page' : `${count} pages`} of ${input.site} ${one ? 'is' : 'are'} gone`,
    [
      `Hi ${input.name}, Replyo read ${input.site} again for ${input.botName}, and ${one ? 'a page it used to read now answers' : `${count} pages it used to read now answer`} "not found":`,
      ...input.pages.map((page) => `${page.path} (gone since ${page.goneOn})`),
      ...(input.more ? [`…and ${input.more} more.`] : []),
      `${input.botName} no longer answers from ${one ? 'it' : 'them'}. If ${one ? 'it has' : 'they have'} moved, add the new address on the bot's Content page. The rest of the site is read again every week, so changes there reach the bot by themselves.`,
    ],
    input.contentLink ? { label: "Open the bot's content", url: input.contentLink } : undefined,
  );
}

/** What an owner's booking email says (core/bookings/emails.ts reads it from the booking). */
export interface BookingEmailFacts {
  botName: string;
  /** Who it is for; null once their data was deleted. */
  customer: string | null;
  phone: string | null;
  phoneVerified: boolean;
  service: string;
  /** "Sat 30 Nov, 6–7 pm (Asia/Kolkata)". */
  when: string;
  resource: string;
  reference: string;
  /** "₹1,200"; none for a free service. */
  price?: string;
  /** It waits for the owner's approval. */
  waiting: boolean;
  /** Waiting: when it is declined by itself if nobody approves it ("Mon 30 Nov, 5 pm (…)"). */
  decideBy?: string;
  /** It replaced a booking the customer moved: that one's time. */
  movedFrom?: string;
  /** Milestone 2: its advance ("₹500"), when it takes one. */
  advance?: string;
  /** Refunds that kept failing at Razorpay: how much, and Razorpay's last word. */
  refundFailed?: { amount: string; reason: string | null };
}

/**
 * A booking made in a chat (docs/BOOKINGS.md §8): the account's owners hear, once — one email for
 * a move too, saying where it moved from. One waiting for approval says so, and what happens if
 * nobody answers.
 */
export function bookingNewMessage(
  input: BookingEmailFacts & { to: string; name: string; bookingsLink?: string },
): MailMessage {
  const who = input.customer ?? 'A customer';
  const subject = input.waiting
    ? `${input.botName}: booking ${input.reference} waits for your approval`
    : input.movedFrom
      ? `${input.botName}: booking ${input.reference} moved`
      : `${input.botName}: new booking ${input.reference}`;
  return notice(
    input.to,
    subject,
    [
      input.movedFrom
        ? `Hi ${input.name}, ${who} moved their booking with ${input.botName} in the chat, to ${input.when}.`
        : `Hi ${input.name}, ${who} booked ${input.service} with ${input.botName} in the chat.`,
      `When: ${input.when}`,
      `Service: ${input.service}`,
      `Resource: ${input.resource}`,
      ...(input.price ? [`Price: ${input.price}`] : []),
      ...(input.phone
        ? [
            `Phone: ${input.phone}${input.phoneVerified ? '' : ' (typed in the chat, not verified)'}`,
          ]
        : []),
      `Reference: ${input.reference}`,
      ...(input.movedFrom ? [`It was: ${input.movedFrom}`] : []),
      ...(input.waiting
        ? [
            'It waits for your approval: approve or decline it on the Bookings page. If nobody does before it is too close to the start, it is declined by itself and the customer is told.',
          ]
        : []),
    ],
    input.bookingsLink ? { label: 'Open bookings', url: input.bookingsLink } : undefined,
  );
}

/**
 * A request has waited 30 minutes for approval (docs/BOOKINGS.md §15): the owners hear, once —
 * the customer is waiting for an answer, and the slot is held for them meanwhile.
 */
export function bookingWaitingMessage(
  input: BookingEmailFacts & { to: string; name: string; bookingsLink?: string },
): MailMessage {
  const who = input.customer ?? 'A customer';
  return notice(
    input.to,
    `${input.botName}: booking ${input.reference} is still waiting for your approval`,
    [
      `Hi ${input.name}, ${who} asked ${input.botName} for a booking in the chat half an hour ago, and it is still waiting for your approval.`,
      `When: ${input.when}`,
      `Service: ${input.service}`,
      `Resource: ${input.resource}`,
      ...(input.price ? [`Price: ${input.price}`] : []),
      ...(input.phone
        ? [
            `Phone: ${input.phone}${input.phoneVerified ? '' : ' (typed in the chat, not verified)'}`,
          ]
        : []),
      `Reference: ${input.reference}`,
      `Approve or decline it on the Bookings page: the customer is told either way.${input.decideBy ? ` If nobody does by ${input.decideBy}, it is declined by itself.` : ''}`,
    ],
    input.bookingsLink ? { label: 'Open bookings', url: input.bookingsLink } : undefined,
  );
}

/** A customer cancelled their booking in the chat (§8): the owners hear, once. */
export function bookingCancelledMessage(
  input: BookingEmailFacts & { to: string; name: string; bookingsLink?: string },
): MailMessage {
  const who = input.customer ?? 'A customer';
  return notice(
    input.to,
    `${input.botName}: booking ${input.reference} cancelled`,
    [
      `Hi ${input.name}, ${who} cancelled their booking with ${input.botName} in the chat.`,
      `It was: ${input.service}, ${input.when}, ${input.resource} (${input.reference}).`,
      'The slot is free again: the bot can offer it to someone else.',
    ],
    input.bookingsLink ? { label: 'Open bookings', url: input.bookingsLink } : undefined,
  );
}

/**
 * A refund owed to a customer kept failing at Razorpay (docs/BOOKINGS.md §12): the owners hear
 * once, and what to do — refund it from Razorpay's own dashboard, or try again from Replyo's.
 */
export function bookingRefundFailedMessage(
  input: BookingEmailFacts & { to: string; name: string; bookingsLink?: string },
): MailMessage {
  const who = input.customer ?? 'a customer';
  const amount = input.refundFailed?.amount ?? input.advance ?? 'the advance';
  return notice(
    input.to,
    `${input.botName}: a refund for booking ${input.reference} failed`,
    [
      `Hi ${input.name}, Replyo tried several times to refund ${amount} to ${who} for booking ${input.reference} (${input.service}, ${input.when}), and Razorpay didn't take it.`,
      ...(input.refundFailed?.reason
        ? [`Razorpay's last answer: ${input.refundFailed.reason}`]
        : []),
      'Refund it from your Razorpay dashboard (Transactions → Payments), or press "Refund advance" on the booking in Replyo to try again. The customer was told the refund is on its way.',
    ],
    input.bookingsLink ? { label: 'Open bookings', url: input.bookingsLink } : undefined,
  );
}

/** Links carry their secret after `#`: browsers never send it to a server or a Referer. */
export const dashboardLinks = (dashboardUrl: string) => {
  const base = dashboardUrl.replace(/\/+$/, '');
  return {
    invitation: (token: string) => `${base}/invite#token=${token}`,
    passwordReset: (token: string) => `${base}/reset-password#token=${token}`,
    // After the #, so the token never reaches a server log or a Referer (like the others).
    verifyEmail: (token: string) => `${base}/verify-email#token=${token}`,
    signIn: () => `${base}/sign-in`,
    account: () => `${base}/account`,
    // A bot opens on its Content tab.
    botContent: (botId: string) => `${base}/bots/${botId}`,
    // The bookings calendar (docs/BOOKINGS.md §7).
    bookings: () => `${base}/bookings`,
  };
};
