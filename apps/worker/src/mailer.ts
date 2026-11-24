import type { AlertMailer } from '@replyo/core';
import nodemailer from 'nodemailer';

/**
 * Owner emails over SMTP (Phase 5, D-088): new leads and handoffs that waited 15 minutes.
 * Locally Mailpit catches them (http://localhost:8025); in production any SMTP service
 * (e.g. Amazon SES). nodemailer speaks SMTP properly — STARTTLS, auth, encoded headers —
 * which isn't worth writing ourselves. Short timeouts: the minute job retries anyway.
 */
export function createSmtpMailer(options: { url: string; from: string }): AlertMailer & {
  close(): void;
} {
  const url = new URL(options.url);
  const transport = nodemailer.createTransport({
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'smtps:' ? 465 : 587,
    secure: url.protocol === 'smtps:',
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
    close: () => transport.close(),
  };
}
