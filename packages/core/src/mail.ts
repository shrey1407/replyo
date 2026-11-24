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

/** Links carry their secret after `#`: browsers never send it to a server or a Referer. */
export const dashboardLinks = (dashboardUrl: string) => {
  const base = dashboardUrl.replace(/\/+$/, '');
  return {
    invitation: (token: string) => `${base}/invite#token=${token}`,
    passwordReset: (token: string) => `${base}/reset-password#token=${token}`,
  };
};
