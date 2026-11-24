import { expect, test } from '@playwright/test';
import { stack } from './stack-info.js';

/** The shareable link page on a computer: the chat, with a QR code to continue on a phone. */

test('the link page shows a QR code beside the chat on a computer', async ({ page }) => {
  const { api, handle } = stack();
  await page.goto(`${api}/c/${handle}`);
  const qr = page.getByAltText('QR code for this chat');
  await expect(qr).toBeVisible();
  expect(await qr.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(
    page.getByText("Hi! I'm the assistant for Kurta Corner. How can I help?"),
  ).toBeVisible();
});

test("a link that doesn't exist says so", async ({ page }) => {
  const response = await page.goto(`${stack().api}/c/no-such-bot-here`);
  expect(response?.status()).toBe(404);
  await expect(page.getByText('This chat link doesn’t exist.')).toBeVisible();
});
