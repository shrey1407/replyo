/**
 * Phase 6 end to end: a stranger signs up, confirms their email, starts an account and follows
 * the getting-started checklist to a live bot — a Q&A bot from a few lines of text, tried in
 * the test chat, then chatting on its link page.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, linkFromEmail, stackReady } from './helpers.js';

const email = `stranger-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;

test.beforeAll(async () => {
  await stackReady();
});

test('a stranger signs up and gets a bot live without help', async ({ page }) => {
  failOnDialogs(page);
  const started = Date.now();

  await page.goto('/sign-in');
  await page.getByRole('link', { name: 'Create an account' }).click();
  await page.getByLabel('Your name').fill('Sana Stranger');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  // The link from the email confirms the address; then sign in.
  await page.goto(await linkFromEmail(email, /http\S+\/verify-email#token=[A-Za-z0-9_.-]+/));
  await expect(page.getByRole('heading', { name: 'Your email is confirmed' })).toBeVisible();
  await page.getByRole('link', { name: 'Sign in' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();

  // No account yet: start one, and land on the checklist.
  await page.getByLabel('Account name').fill('Sana Tutoring');
  await page.getByRole('button', { name: 'Start my account' }).click();
  const checklist = page.getByTestId('onboarding');
  await expect(checklist).toBeVisible();

  // A Q&A bot from a few lines of text.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Q&A bot').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Sana Help');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Sana Help' })).toBeVisible();
  await page
    .getByRole('group', { name: 'Kind of content' })
    .getByRole('button', { name: 'Text' })
    .click();
  await page.getByLabel('Title').fill('Classes');
  await page
    .getByRole('textbox', { name: /^Text/ })
    .fill('Maths classes run on weekday evenings from 6 pm to 8 pm. A month costs Rs 1,500.');
  await page.getByRole('button', { name: 'Add' }).click();
  const row = page.getByTestId('source-row').filter({ hasText: 'Classes' });
  await expect(row.getByText(/^Ready · \d+ pieces?$/)).toBeVisible({ timeout: 60_000 });

  // Try it, then put it live, and chat on its link page.
  await page.getByRole('link', { name: 'Publish' }).click();
  const testChat = page.getByTestId('test-chat');
  await testChat.getByLabel('Your message').fill('When are the classes?');
  await testChat.getByLabel('Your message').press('Enter');
  await expect(testChat.getByText(/\(mock AI\)/).last()).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Go live' }).click();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();
  const link = await page.getByTestId('link-url').innerText();
  const visitor = await page.context().newPage();
  failOnDialogs(visitor);
  await visitor.goto(link);
  await visitor.getByLabel('Your message').fill('How much is a month?');
  await visitor.getByLabel('Your message').press('Enter');
  await expect(visitor.getByText(/\(mock AI\)/).last()).toBeVisible({ timeout: 30_000 });
  await visitor.close();

  // Every step done: the checklist steps aside.
  await page.getByRole('link', { name: 'Bots' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();
  await expect(checklist).toHaveCount(0);
  // "Under 10 minutes without help": this run takes well under one.
  expect(Date.now() - started).toBeLessThan(10 * 60_000);
});
