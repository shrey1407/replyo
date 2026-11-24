import { expect, test, type Page } from '@playwright/test';
import { stack } from './stack-info.js';

/** The example shop (Next.js + @replyo/react): done-when "a logged-in user's chat follows them". */

async function logIn(page: Page, name: string) {
  await page.goto(`${stack().shop}/login`);
  await page.getByRole('button', { name: `Log in as ${name}` }).click();
  await expect(page.getByTestId('who')).toHaveText(name);
}

async function openChat(page: Page) {
  await page.getByRole('button', { name: 'Open chat' }).click();
  return page.getByRole('dialog');
}

async function say(page: Page, text: string) {
  const chat = page.getByRole('dialog');
  await chat.getByLabel('Your message').fill(text);
  await chat.getByLabel('Your message').press('Enter');
  // Each message starts with who wrote it, for screen readers ("You: …").
  await expect(chat.getByText(`You: ${text}`)).toBeVisible();
}

test('an anonymous visitor chats through the bubble', async ({ page }) => {
  await page.goto(stack().shop);
  const chat = await openChat(page);
  await expect(chat.getByText(/You're chatting with Kurta Corner's AI assistant/)).toBeVisible();
  await say(page, 'Do you deliver to Pune?');
  await expect(chat.getByText(/\(mock AI\)/).last()).toBeVisible();
  await expect(chat.getByText('Sending…')).toHaveCount(0);
});

test("a logged-in customer's chat follows them to another device", async ({ browser }) => {
  const phone = await (await browser.newContext()).newPage();
  await logIn(phone, 'Asha Verma');
  await openChat(phone);
  await say(phone, 'Where is my order 1042?');
  await expect(
    phone
      .getByRole('dialog')
      .getByText(/\(mock AI\)/)
      .last(),
  ).toBeVisible();

  const laptop = await (await browser.newContext()).newPage();
  await logIn(laptop, 'Asha Verma');
  const chat = await openChat(laptop);
  await expect(chat.getByText('You: Where is my order 1042?')).toBeVisible();

  // Someone else on the same laptop never sees Asha's chat (EC-P12).
  await laptop.keyboard.press('Escape');
  await expect(laptop.getByRole('dialog')).toHaveCount(0);
  await laptop.getByRole('button', { name: 'Log out' }).click();
  await logIn(laptop, 'Ravi Kumar');
  const ravi = laptop.getByRole('dialog');
  if (!(await ravi.isVisible())) await openChat(laptop);
  await expect(laptop.getByRole('dialog').getByText(/Hi! I'm the assistant/)).toBeVisible();
  await expect(laptop.getByText('Where is my order 1042?')).toHaveCount(0);
});

test("the kit keeps its look under the shop's aggressive CSS reset (EC-R08)", async ({ page }) => {
  await page.goto(stack().shop);
  const launcher = page.getByRole('button', { name: 'Open chat' });
  // The shop's reset makes every button square and transparent; the kit's classes win.
  await expect(launcher).toHaveCSS('border-radius', '999px');
  await expect(launcher).toHaveCSS('background-color', 'rgb(138, 90, 43)');
  await expect(launcher).toHaveCSS('position', 'relative');
});

test('the inline panel on the help page', async ({ page }) => {
  await page.goto(`${stack().shop}/help`);
  const input = page.getByLabel('Your message');
  await input.fill('What sizes do you have?');
  await input.press('Enter');
  await expect(
    page
      .getByRole('log')
      .getByText(/\(mock AI\)/)
      .last(),
  ).toBeVisible();
});
