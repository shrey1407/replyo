/**
 * The in-app assistant (D-117), on the mock AI: a new owner asks it for a bot, and the browser
 * makes it through the ordinary API and moves to the bot's page; putting the bot live waits for
 * a yes; the conversation survives closing the panel; and a key typed into it is never sent.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `owner-${randomBytes(4).toString('hex')}@e2e-a.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Tea Room');
});

test('the assistant makes a bot, puts it live after a yes, and keeps keys out', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Asha Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Tea Room' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // Open it from the sidebar and ask for a bot.
  await page.getByRole('button', { name: 'Ask Replyo' }).click();
  const panel = page.getByRole('complementary', { name: 'Replyo assistant' });
  const box = panel.getByLabel('Message to the assistant');
  await expect(box).toBeFocused();
  await box.fill('Make a Q&A bot called Tea Corner');
  await box.press('Enter');

  // It made the bot with the ordinary API and moved to its page.
  await expect(panel.getByText('Made the bot “Tea Corner”')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tea Corner' })).toBeVisible();
  await expect(panel.getByText('(mock AI) Done. Anything else?')).toBeVisible();

  // Going live waits for a yes; "Not now" leaves it a draft.
  await box.fill('Put it live');
  await box.press('Enter');
  await panel.getByRole('button', { name: 'Not now' }).click();
  await expect(panel.getByText('(mock AI) Okay, I left it as it is.')).toBeVisible();
  await box.fill('Put it live');
  await box.press('Enter');
  await panel.getByRole('button', { name: 'Yes, put it live' }).click();
  await expect(panel.getByText('“Tea Corner” is live')).toBeVisible();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();

  // Closing keeps the conversation.
  await panel.getByRole('button', { name: 'Close the assistant' }).click();
  await expect(panel).toBeHidden();
  await page.getByRole('button', { name: 'Ask Replyo' }).click();
  await expect(panel.getByText('Make a Q&A bot called Tea Corner')).toBeVisible();

  // Something key-shaped never leaves the page. Built at runtime: no key literal in the repo.
  const turns: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/assistant/turn')) turns.push(request.postData() ?? '');
  });
  const key = ['sk', 'or', 'v1', 'k'.repeat(30)].join('-');
  await box.fill(`here is my key ${key}`);
  await box.press('Enter');
  await expect(panel.getByText(/looks like a token or a key, so it wasn’t sent/)).toBeVisible();
  await expect(box).toHaveValue(`here is my key ${key}`);
  expect(turns).toEqual([]);
});
