/**
 * Phase 6 end to end: an owner on the free trial chooses a plan, pays on (fake) Razorpay's own
 * page with the test card, comes back, and finds the plan active — because Razorpay's signed
 * webhook said so, not because the browser did (D-110). Then they switch plans, confirming it's
 * them.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `billing-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Bookshop');
});

test('an owner on the trial chooses a plan, pays on Razorpay, and switches plans', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Bina Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Bookshop' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  await page.getByRole('link', { name: 'Billing' }).click();
  const standing = page.getByTestId('billing-standing');
  await expect(standing).toContainText('Free trial: 14 days left');
  await expect(page.getByTestId('plan-starter')).toContainText('₹499 a month');

  // Razorpay's own page (the fake), with its test card.
  await page.getByTestId('plan-starter').getByRole('button', { name: 'Choose Starter' }).click();
  await expect(page.getByText('Fake Razorpay · test mode · no real money')).toBeVisible();
  await page.getByRole('button', { name: /Pay with test card/ }).click();
  await expect(page.getByRole('heading', { name: 'Payment successful' })).toBeVisible();

  // Back in Replyo: the plan is active, as Razorpay's signed webhook said.
  await page.goto('/billing');
  await expect(standing).toContainText('Starter, paid until');
  await expect(page.getByTestId('plan-starter').getByText('Your plan')).toBeVisible();

  // Switching asks the owner to confirm it's them.
  await page.getByTestId('plan-growth').getByRole('button', { name: 'Switch to Growth' }).click();
  await page.getByLabel('Your password').fill(password);
  await page.getByRole('button', { name: 'Switch plans' }).click();
  await expect(page.getByTestId('plan-growth').getByText('Your plan')).toBeVisible();
  await expect(standing).toContainText('Growth, paid until');
});
