/**
 * What the dashboard's Playwright specs share: waiting for the stack, inviting a first owner
 * (the link arrives by email, in Mailpit), playing a Telegram customer on the fake Telegram,
 * and failing on any dialog a page opens.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { E2E, e2eEnv } from './env.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function ready(url: string) {
  for (let i = 0; i < 120; i += 1) {
    const ok = await fetch(url)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return;
    await pause(500);
  }
  throw new Error(`${url} never became ready`);
}

export const stackReady = () =>
  Promise.all([
    ready(`http://127.0.0.1:${E2E.ports.api}/readyz`),
    ready(`http://127.0.0.1:${E2E.ports.worker}/readyz`),
    ready(E2E.dashboardUrl),
  ]);

/** The first owner is invited from the command line; the link arrives by email (Mailpit). */
export async function inviteFirstOwner(email: string, accountName: string): Promise<string> {
  const run = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'apps/migrate/src/index.ts',
      'invite',
      '--email',
      email,
      '--new-account',
      accountName,
    ],
    { cwd: root, env: e2eEnv(), encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`invite failed: ${run.stderr}`);
  for (let i = 0; i < 40; i += 1) {
    const found = (await fetch(
      `${E2E.mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    ).then((r) => r.json())) as { messages: { ID: string }[] };
    if (found.messages.length > 0) {
      const message = (await fetch(`${E2E.mailpit}/api/v1/message/${found.messages[0]!.ID}`).then(
        (r) => r.json(),
      )) as { Text: string };
      const link = /http\S+\/invite#token=[A-Za-z0-9_-]+/.exec(message.Text)?.[0];
      if (link) return link;
    }
    await pause(250);
  }
  throw new Error('the invitation email never arrived');
}

/** The first link matching `pattern` in the newest email to `email` (Mailpit). */
export async function linkFromEmail(email: string, pattern: RegExp): Promise<string> {
  for (let i = 0; i < 40; i += 1) {
    const found = (await fetch(
      `${E2E.mailpit}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`,
    ).then((r) => r.json())) as { messages: { ID: string }[] };
    for (const item of found.messages) {
      const message = (await fetch(`${E2E.mailpit}/api/v1/message/${item.ID}`).then((r) =>
        r.json(),
      )) as { Text: string };
      const link = pattern.exec(message.Text)?.[0];
      if (link) return link;
    }
    await pause(250);
  }
  throw new Error(`no email with a link like ${String(pattern)} reached ${email}`);
}

interface SentMessage {
  params: {
    chat_id: number | string;
    text?: string;
    reply_markup?: { inline_keyboard: { callback_data: string }[][] };
  };
}

/** A Telegram customer on the fake Telegram, writing to the bot with this Telegram ID. */
export function telegramCustomer(telegramBotId: number, name: string) {
  const base = `http://127.0.0.1:${E2E.ports.channels}/_control/telegram/${telegramBotId}`;
  const from = {
    id: 990_000_000 + Math.floor(Math.random() * 1_000_000),
    is_bot: false,
    first_name: name,
  };
  let messageId = 1;
  const send = (update: object) =>
    fetch(`${base}/updates`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(update),
    });
  const received = async () =>
    ((await fetch(`${base}/calls?method=sendMessage`).then((r) => r.json())) as SentMessage[])
      .filter((c) => String(c.params.chat_id) === String(from.id))
      .map((c) => c.params);
  const write = (text: string) =>
    send({
      message: {
        message_id: messageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private' },
        from,
        text,
        ...(text.startsWith('/')
          ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] }
          : {}),
      },
    });
  return {
    write,
    received,
    /** /start, then Agree (D-037). */
    async agree() {
      await write('/start');
      let agree: string | undefined;
      for (let i = 0; i < 60 && !agree; i += 1) {
        agree = (await received())
          .flatMap((c) => c.reply_markup?.inline_keyboard.flat() ?? [])
          .map((b) => b.callback_data)
          .find((d) => d.startsWith('v1:consent:'));
        if (!agree) await pause(250);
      }
      if (!agree) throw new Error('no consent button arrived');
      await send({
        callback_query: {
          id: `cb-${Date.now()}`,
          from,
          message: { message_id: 1, date: 1, chat: { id: from.id, type: 'private' } },
          data: agree,
        },
      });
    },
    /** Waits until a message containing `text` reached them. */
    async receives(text: string) {
      for (let i = 0; i < 120; i += 1) {
        if ((await received()).some((m) => m.text?.includes(text))) return;
        await pause(250);
      }
      const got = (await received()).map((m) => m.text ?? '(no text)');
      throw new Error(`"${text}" never reached ${name}; they got: ${JSON.stringify(got)}`);
    },
  };
}

/** Nothing on a page may ever run script from what customers wrote (T-09, EC-G07). */
export function failOnDialogs(page: Page) {
  page.on('dialog', (dialog) => {
    throw new Error(`a page opened a dialog: ${dialog.message()}`);
  });
}
