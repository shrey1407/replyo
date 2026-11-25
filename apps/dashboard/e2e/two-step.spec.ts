/**
 * Phase 6 end to end: an owner turns on two-step sign-in from the nudge, scans the QR code
 * (this test reads the typed-in key instead and plays the authenticator app), signs in with a
 * code and then with a backup code, invites a second owner (which asks them to confirm it's
 * them), and turns two-step sign-in off again, confirming once more (D-107).
 */
import { randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { appCode } from '../../../test/authenticator.js';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `two-step-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Locksmiths');
});

async function signOutAndIn(page: Page) {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Two-step sign-in' })).toBeVisible();
}

test('an owner turns on two-step sign-in, signs in with codes, and turns it off', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Lata Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Locksmiths' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // Owners are nudged until it's on.
  const nudge = page.getByTestId('two-step-nudge');
  await expect(nudge).toBeVisible();
  await nudge.getByRole('link', { name: 'Turn it on' }).click();
  const card = page.locator('#two-step');
  await card.getByLabel('Your password').fill(password);
  await card.getByRole('button', { name: 'Set up two-step sign-in' }).click();
  await expect(card.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();

  // The app: the key the page shows for typing in by hand.
  const key = (await card.getByTestId('two-step-key').innerText()).replace(/\s+/g, '');
  const app = `otpauth://totp/Replyo?secret=${key}`;
  await card.getByLabel('Code from the app').fill(appCode(app));
  await card.getByRole('button', { name: 'Turn on' }).click();
  const codes = card.getByTestId('backup-codes').locator('code');
  await expect(codes).toHaveCount(10);
  const backupCode = await codes.first().innerText();
  await card.getByRole('button', { name: "I've saved them" }).click();
  await expect(card.getByText('10 backup codes left.')).toBeVisible();
  await expect(nudge).toBeHidden();

  // Signing in now takes a code from the app…
  await signOutAndIn(page);
  await page.getByLabel('Code from your authenticator app').fill(appCode(app));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // …or, once, a backup code.
  await signOutAndIn(page);
  await page.getByRole('button', { name: 'Use a backup code' }).click();
  await page.getByLabel('Backup code').fill(backupCode);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // Making someone an owner: confirm it's you, with the password and a code.
  await page.getByRole('link', { name: 'Team' }).click();
  const inviting = page.locator('section', {
    has: page.getByRole('heading', { name: 'Invite someone' }),
  });
  await inviting
    .getByLabel('Email')
    .fill(`partner-${randomBytes(3).toString('hex')}@e2e-c.replyo.test`);
  await inviting.getByRole('combobox').selectOption('owner');
  await inviting.getByLabel('Your password').fill(password);
  await inviting.getByLabel('Code from your authenticator app').fill(appCode(app));
  await inviting.getByRole('button', { name: 'Send invitation' }).click();
  await expect(inviting.getByText('Invitation sent.')).toBeVisible();

  // Turning it off: confirm it's you, with the password and a code.
  await page.getByRole('link', { name: 'Account' }).click();
  await expect(card.getByText('9 backup codes left.')).toBeVisible();
  await card.getByRole('button', { name: 'Turn off' }).click();
  await card.getByLabel('Your password').fill(password);
  await card.getByLabel('Code from your authenticator app').fill(appCode(app));
  await card.getByRole('button', { name: 'Turn off two-step sign-in' }).click();
  await expect(card.getByRole('button', { name: 'Set up two-step sign-in' })).toBeVisible();
  await expect(nudge).toBeVisible();
});
