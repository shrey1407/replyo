import { expect, test } from '@playwright/test';
import { stack } from './stack-info.js';

/** A bot's shareable link page on a phone: done-when "a bot's shareable link works on a phone". */

test("a bot's shareable link works on a phone", async ({ page }) => {
  const { api, handle } = stack();
  await page.goto(`${api}/c/${handle}`);
  await expect(page).toHaveTitle('Kurta Corner — chat');
  const input = page.getByLabel('Your message');
  await expect(input).toBeVisible();
  // The chat fills the screen; the QR code is for computers.
  await expect(page.getByAltText('QR code for this chat')).toBeHidden();
  const chat = await page.locator('.chat').boundingBox();
  expect(Math.round(chat!.width)).toBe(page.viewportSize()!.width);
  // 16px text, so phones don't zoom in on the field.
  await expect(input).toHaveCSS('font-size', '16px');
  await input.tap();
  await input.fill('Do you ship to Delhi?');
  await page.getByRole('button', { name: 'Send' }).tap();
  await expect(
    page
      .getByRole('log')
      .getByText(/\(mock AI\)/)
      .last(),
  ).toBeVisible();
});
