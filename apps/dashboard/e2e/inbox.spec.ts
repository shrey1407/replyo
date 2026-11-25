/**
 * Phase 5's team inbox end to end (PLAN.md "Tests"): a customer asks for a person on Telegram,
 * the chat waits in the inbox, someone from the team takes it and replies, the customer gets
 * the reply, a note is kept, and the chat is resolved.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady, telegramCustomer } from './helpers.js';

const email = `inbox-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
const telegramBotId = 7_200_000_000 + Math.floor(Math.random() * 100_000_000);
// Token-shaped, built at runtime: no token literal in the repository (gitleaks).
const fakeToken = `${telegramBotId}:AA${'y'.repeat(33)}`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Care');
});

test('a customer asks for a person; the team takes the chat, replies and resolves it', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Ira Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Care' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // A customer-care bot (it can hand chats to a person), on a fake Telegram bot, live.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Customer care').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Shop Care');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Shop Care' })).toBeVisible();
  await page.getByRole('link', { name: 'Publish' }).click();
  await page.getByLabel('Bot token').fill(fakeToken);
  await page.getByRole('button', { name: 'Connect Telegram' }).click();
  await expect(page.getByText(`Connected @mock_${telegramBotId}_bot`)).toBeVisible();
  await page.getByRole('button', { name: 'Go live' }).click();
  await page.getByRole('button', { name: 'Go live anyway' }).click();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();

  // The customer asks for a person.
  const meena = telegramCustomer(telegramBotId, 'Meena');
  await meena.agree();
  await meena.write('/human');
  await meena.receives('a person from Shop Care will reply here');

  // It waits in the inbox; the owner takes it and replies.
  await page.getByRole('link', { name: /^Inbox/ }).click();
  const item = page.getByTestId('inbox-item').filter({ hasText: 'Meena' });
  await expect(item).toBeVisible({ timeout: 30_000 });
  await expect(item).toContainText('Asked for a person');
  await item.click();
  const panel = page.getByTestId('work-panel');
  await panel.getByRole('button', { name: "I'll take it" }).click();
  await expect(panel.getByText('With you')).toBeVisible();
  await page.getByLabel('Your reply').fill('Hi Meena, Ira here. How can I help?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const sent = page.getByTestId('message').filter({ hasText: 'Hi Meena, Ira here.' });
  await expect(sent).toContainText('Ira Owner (team)');
  await meena.receives('Hi Meena, Ira here. How can I help?');
  await expect(sent).toContainText('✓ sent', { timeout: 30_000 });

  // A note for the team, then done.
  await page.getByLabel('New note').fill('Asked about a refund.');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByTestId('note').filter({ hasText: 'Asked about a refund.' })).toBeVisible();
  await panel.getByRole('button', { name: 'Resolve' }).click();
  await expect(panel.getByText('Resolved. If they write again, the AI answers.')).toBeVisible();
  await page.getByRole('tab', { name: 'Done' }).click();
  await expect(page.getByTestId('inbox-item').filter({ hasText: 'Meena' })).toBeVisible();
});
