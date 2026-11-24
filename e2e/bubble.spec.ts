import { expect, test } from '@playwright/test';
import { stack } from './stack-info.js';

/**
 * The script-tag bubble on plain HTML pages: done-when "works on a plain HTML page and refuses
 * to load on a domain that isn't allowed" (EC-P01, D-047).
 */

test('the script-tag bubble chats on a plain HTML page', async ({ page }) => {
  await page.goto(stack().allowedPage);
  // The launcher lives in the loader's shadow root; its label says what a click will do.
  const launcher = page.locator('[data-replyo] .launcher');
  await expect(launcher).toHaveAccessibleName('Open chat');
  await launcher.click();
  await expect(launcher).toHaveAttribute('aria-expanded', 'true');
  await expect(launcher).toHaveAccessibleName('Close chat');
  const chat = page.frameLocator('iframe[title="Chat"]');
  const input = chat.getByLabel('Your message');
  await input.fill('Hello from a plain page');
  await input.press('Enter');
  await expect(chat.getByText('You: Hello from a plain page')).toBeVisible();
  await expect(chat.getByText(/\(mock AI\)/).last()).toBeVisible();
  // The chat's close button hides it, and the launcher gets the focus back.
  await chat.getByRole('button', { name: 'Close chat' }).click();
  await expect(launcher).toHaveAttribute('aria-expanded', 'false');
  await expect(launcher).toBeFocused();
});

test("the bubble doesn't load on a site that isn't allowed, even when forced", async ({ page }) => {
  const config = page.waitForResponse((response) => response.url().includes('/v1/bubble/config'));
  await page.goto(stack().blockedPage);
  expect((await config).status()).toBe(403);
  await expect(page.locator('[data-replyo]')).toHaveCount(0);

  // Even put into the page by hand, the browser refuses to show the chat (frame-ancestors).
  const { api, publishableKey, allowedPage } = stack();
  await page.evaluate(
    ({ src }) => {
      const frame = document.createElement('iframe');
      frame.id = 'forced';
      frame.src = src;
      document.body.append(frame);
    },
    { src: `${api}/v1/frame?key=${publishableKey}&parent=${encodeURIComponent(allowedPage)}` },
  );
  await page.waitForTimeout(1_500);
  await expect(page.frameLocator('#forced').locator('#replyo')).toHaveCount(0);
});
