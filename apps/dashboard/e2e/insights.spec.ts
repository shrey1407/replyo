/**
 * Phase 6 end to end: a visitor chats with a live Q&A bot on its link page and rates the
 * answer 👍; the owner then finds the chat, the rating and the AI's topic on the Insights page,
 * and the web chat's AI costs on the Costs page (D-112, D-113).
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `insights-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Music School');
});

test('a visitor rates an answer, and the owner sees it in Insights and Costs', async ({ page }) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Ravi Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Music School' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // A Q&A bot with a little content, live.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Q&A bot').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Music Help');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Music Help' })).toBeVisible();
  await page
    .getByRole('group', { name: 'Kind of content' })
    .getByRole('button', { name: 'Text' })
    .click();
  await page.getByLabel('Title').fill('Lessons');
  await page
    .getByRole('textbox', { name: /^Text/ })
    .fill('Guitar lessons run on Saturdays from 10 am. A month of lessons costs Rs 2,000.');
  await page.getByRole('button', { name: 'Add' }).click();
  const row = page.getByTestId('source-row').filter({ hasText: 'Lessons' });
  await expect(row.getByText(/^Ready · \d+ pieces?$/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole('link', { name: 'Publish' }).click();
  await page.getByRole('button', { name: 'Go live' }).click();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();
  const link = await page.getByTestId('link-url').innerText();

  // A visitor asks on the link page and finds the answer helpful.
  const visitor = await page.context().newPage();
  failOnDialogs(visitor);
  await visitor.goto(link);
  await visitor.getByLabel('Your message').fill('When are guitar lessons held?');
  await visitor.getByLabel('Your message').press('Enter');
  const answer = visitor.getByTestId('replyo-message').filter({ hasText: '(mock AI)' }).last();
  await expect(answer).toBeVisible({ timeout: 30_000 });
  const helpful = answer.getByRole('button', { name: 'Helpful', exact: true });
  await helpful.click();
  await expect(helpful).toHaveAttribute('aria-pressed', 'true');
  // It stays rated after a reload: the rating was saved.
  await visitor.reload();
  await expect(
    visitor
      .getByTestId('replyo-message')
      .filter({ hasText: '(mock AI)' })
      .last()
      .getByRole('button', { name: 'Helpful', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await visitor.close();

  // The owner's Insights: the chat, the rating, the topic.
  await page.getByRole('link', { name: 'Insights' }).click();
  await expect(page.getByTestId('kpi-conversations')).toContainText('1');
  await expect(page.getByTestId('kpi-helpful')).toContainText('1 👍 · 0 👎');
  await expect(page.getByRole('heading', { name: 'Top questions' })).toBeVisible();
  // The mock AI names a topic from the question's first three words, plurals trimmed.
  await expect(page.getByText('guitar lesson held')).toBeVisible();
  await page.getByText('What these numbers mean').click();
  await expect(page.getByText(/counts once for each day a customer wrote/)).toBeVisible();

  // And Costs: the web chat's AI, with WhatsApp's rupee prices explained.
  await page.getByRole('link', { name: 'Costs' }).click();
  await expect(page.getByTestId('costs-by-app')).toContainText('Web chat');
  await expect(page.getByTestId('wa-rates')).toContainText("WhatsApp's rupee prices aren't set");
});
