/**
 * Phase 4 end to end (PLAN.md "Tests"): an invited owner signs in, creates a bot, adds a PDF,
 * sees it read, and connects a (fake) Telegram bot; then a customer's hostile name shows as
 * text, the bot's privacy page is public, and deleting a person's data really deletes it.
 * The test chat and the shareable link come with track A's kit.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { E2E, e2eEnv } from './env.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const pdf = fileURLToPath(new URL('../../../test/fixtures/knowledge/clinic.pdf', import.meta.url));
const email = `owner-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
const telegramBotId = 7_100_000_000 + Math.floor(Math.random() * 100_000_000);
// Token-shaped, built at runtime: no token literal in the repository (gitleaks).
const fakeToken = `${telegramBotId}:AA${'x'.repeat(33)}`;
const hostileName = '<img src=x onerror=alert(1)>';

async function ready(url: string) {
  for (let i = 0; i < 120; i += 1) {
    const ok = await fetch(url)
      .then((r) => r.ok)
      .catch(() => false);
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${url} never became ready`);
}

/** The first owner is invited from the command line; the link arrives by email (Mailpit). */
async function inviteFirstOwner(): Promise<string> {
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
      'E2E Bakery',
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
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('the invitation email never arrived');
}

/** Plays a Telegram customer on the fake Telegram: /start, Agree, then a question. */
async function customerWrites(name: string, text: string) {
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
  const message = (t: string) =>
    send({
      message: {
        message_id: messageId++,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private' },
        from,
        text: t,
        ...(t.startsWith('/')
          ? { entities: [{ type: 'bot_command', offset: 0, length: t.split(' ')[0]!.length }] }
          : {}),
      },
    });
  await message('/start');
  let agree: string | undefined;
  for (let i = 0; i < 60 && !agree; i += 1) {
    const calls = (await fetch(`${base}/calls?method=sendMessage`).then((r) => r.json())) as {
      params: {
        chat_id: number | string;
        reply_markup?: { inline_keyboard: { callback_data: string }[][] };
      };
    }[];
    agree = calls
      .filter((c) => String(c.params.chat_id) === String(from.id))
      .flatMap((c) => c.params.reply_markup?.inline_keyboard.flat() ?? [])
      .map((b) => b.callback_data)
      .find((d) => d.startsWith('v1:consent:'));
    if (!agree) await new Promise((resolve) => setTimeout(resolve, 250));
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
  await message(text);
}

/** Nothing on a page may ever run script from what customers wrote (T-09, EC-G07). */
function failOnDialogs(page: Page) {
  page.on('dialog', (dialog) => {
    throw new Error(`a page opened a dialog: ${dialog.message()}`);
  });
}

let inviteLink: string;

test.beforeAll(async () => {
  await Promise.all([
    ready(`http://127.0.0.1:${E2E.ports.api}/readyz`),
    ready(`http://127.0.0.1:${E2E.ports.worker}/readyz`),
    ready(E2E.dashboardUrl),
  ]);
  inviteLink = await inviteFirstOwner();
});

test('an invited owner builds a bot from a PDF, tests it, and puts it on its link and Telegram', async ({
  page,
}) => {
  failOnDialogs(page);

  // Accept the invitation: name and password, then straight into the account.
  await page.goto(inviteLink);
  await expect(page.getByRole('heading', { name: 'Join E2E Bakery' })).toBeVisible();
  await page.getByLabel('Your name').fill('Ela Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Bakery' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();
  await expect(page.getByText('Live', { exact: true })).toBeVisible();

  // Sign out and back in, the ordinary way.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // Create a Q&A bot.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Q&A bot').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Clinic Helper');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Clinic Helper' })).toBeVisible();

  // Add a PDF and watch it being read — the status updates live, without reloading.
  await page.locator('input[type="file"]').setInputFiles(pdf);
  await page.getByRole('button', { name: 'Add' }).click();
  const row = page.getByTestId('source-row').filter({ hasText: 'clinic.pdf' });
  await expect(row).toBeVisible();
  await expect(row.getByText(/^Ready · \d+ pieces?$/)).toBeVisible({ timeout: 60_000 });

  // Publish: first try the bot in the test chat (the kit's own chat panel), still a draft.
  await page.getByRole('link', { name: 'Publish' }).click();
  const testChat = page.getByTestId('test-chat');
  await expect(
    testChat.getByText(/You're chatting with Clinic Helper's AI assistant/),
  ).toBeVisible();
  await testChat.getByLabel('Your message').fill('Do you open on Sundays?');
  await testChat.getByLabel('Your message').press('Enter');
  await expect(testChat.getByText('You: Do you open on Sundays?')).toBeVisible();
  await expect(testChat.getByText(/\(mock AI\)/).last()).toBeVisible({ timeout: 30_000 });
  // Telegram connects with the token.
  const tokenField = page.getByLabel('Bot token');
  await expect(tokenField).toHaveAttribute('type', 'password');
  await tokenField.fill(fakeToken);
  await page.getByRole('button', { name: 'Connect Telegram' }).click();
  await expect(page.getByText(`Connected @mock_${telegramBotId}_bot`)).toBeVisible();
  // The token is gone from the page, and never shown again.
  await expect(page.locator('body')).not.toContainText(fakeToken.split(':')[1]!);
  await page.getByRole('button', { name: 'Go live' }).click();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();

  // Live on the web too: its shareable link page chats like anywhere else.
  const link = await page.getByTestId('link-url').innerText();
  const visitor = await page.context().newPage();
  failOnDialogs(visitor);
  await visitor.goto(link);
  await visitor.getByLabel('Your message').fill('What are your fees?');
  await visitor.getByLabel('Your message').press('Enter');
  await expect(visitor.getByText('You: What are your fees?')).toBeVisible();
  await expect(visitor.getByText(/\(mock AI\)/).last()).toBeVisible({ timeout: 30_000 });
  await visitor.close();

  // The bot's own privacy notice is public.
  const privacyHref = await page
    .getByRole('link', { name: 'Open', exact: true })
    .getAttribute('href');
  const notice = await page.context().newPage();
  failOnDialogs(notice);
  await notice.goto(privacyHref!);
  await expect(notice.getByRole('heading', { name: 'Clinic Helper — E2E Bakery' })).toBeVisible();
  await expect(notice.getByText(/\/delete_my_data/)).toBeVisible();
  await notice.close();

  // A customer with a hostile name writes on Telegram: it shows as plain text.
  await customerWrites(hostileName, 'Do you open on Sundays?');
  await page.getByRole('link', { name: 'Conversations' }).click();
  const item = page.getByTestId('conversation-item').filter({ hasText: hostileName });
  await expect(item).toBeVisible({ timeout: 30_000 });
  await item.click();
  await expect(
    page.getByTestId('message').filter({ hasText: 'Do you open on Sundays?' }),
  ).toBeVisible();
  await expect(page.getByTestId('message').filter({ hasText: '(mock AI)' })).toBeVisible({
    timeout: 30_000,
  });

  // Delete their data on their behalf: gone within moments.
  await page.getByRole('button', { name: 'Delete their data' }).click();
  await page.getByLabel('Type “delete” to confirm').fill('delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete their data' }).click();
  await expect(page.getByText('Deletion requested.')).toBeVisible();
  await page.getByRole('button', { name: 'Back to conversations' }).click();
  await expect(page.getByTestId('conversation-item').filter({ hasText: hostileName })).toHaveCount(
    0,
    {
      timeout: 30_000,
    },
  );

  // The audit log tells the story.
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText("deleted a person's data")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('connected a channel')).toBeVisible();
});
