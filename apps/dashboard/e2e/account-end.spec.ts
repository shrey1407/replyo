/**
 * Phase 6 end to end: an owner exports everything (a ZIP download, after confirming it's them),
 * sets the account to be deleted (the banner and the date appear on every page), and keeps it
 * after all (D-108).
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `account-end-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Tea Room');
});

test('an owner exports everything, sets the account to be deleted, and keeps it', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Tara Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Tea Room' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();
  await page.getByRole('link', { name: 'Account' }).click();

  // Export everything: confirm it's you, then a ZIP file downloads.
  const exporting = page.locator('form', {
    has: page.getByRole('heading', { name: 'Export everything' }),
  });
  await exporting.getByLabel('Your password').fill('not my password at all');
  await exporting.getByRole('button', { name: 'Download everything' }).click();
  await expect(exporting.getByText('Your password is wrong.')).toBeVisible();
  await exporting.getByLabel('Your password').fill(password);
  const downloading = page.waitForEvent('download');
  await exporting.getByRole('button', { name: 'Download everything' }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^replyo-e2e-tea-room-\d{4}-\d\d-\d\d\.zip$/);
  const zip = await readFile(await download.path());
  expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
  await expect(exporting.getByText(/^Saved replyo-e2e-tea-room-/)).toBeVisible();

  // Delete it: the name, the password, then the banner on every page.
  const closing = page.getByTestId('close-account');
  const deleteButton = closing.getByRole('button', { name: 'Delete this account' });
  await expect(deleteButton).toBeDisabled();
  await closing.getByLabel(/Type the account's name/).fill('E2E Tea Room');
  await closing.getByLabel('Your password').fill(password);
  await deleteButton.click();
  const banner = page.getByTestId('account-banner');
  await expect(banner).toContainText('This account will be deleted on');
  await expect(closing.getByRole('heading', { name: 'Deleting this account' })).toBeVisible();
  await page.getByRole('link', { name: 'Bots' }).click();
  await expect(banner).toBeVisible();

  // Kept after all: the banner goes, and the account is as it was.
  await banner.getByRole('button', { name: 'Keep this account' }).click();
  await expect(banner).toBeHidden();
  await page.getByRole('link', { name: 'Account' }).click();
  await expect(closing.getByRole('heading', { name: 'Delete this account' })).toBeVisible();
});
