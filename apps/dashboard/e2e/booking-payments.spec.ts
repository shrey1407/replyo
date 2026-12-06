/**
 * Bookings' advances end to end (docs/BOOKINGS.md, milestone 2): an owner connects the business's
 * own Razorpay test keys (the fake Razorpay here), sets a ₹500 advance on a service, a customer
 * books in the chat on the fake Telegram (the mock AI), says YES, gets the payment link, pays on
 * the fake's own page with the test card, and the dashboard shows the booking paid. The owner
 * then refunds the advance from the booking's panel.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { E2E } from './env.js';
import { failOnDialogs, inviteFirstOwner, stackReady, telegramCustomer } from './helpers.js';

const email = `advance-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
const telegramBotId = 7_300_000_000 + Math.floor(Math.random() * 100_000_000);
// Token- and key-shaped, built at runtime: no such literal in the repository (gitleaks).
const fakeToken = `${telegramBotId}:AA${'z'.repeat(33)}`;
const keys = {
  keyId: `rzp_test_${randomBytes(9).toString('hex')}`,
  keySecret: `secret-${randomBytes(8).toString('hex')}`,
  webhookSecret: `webhook-${randomBytes(8).toString('hex')}`,
};
const channels = `http://127.0.0.1:${E2E.ports.channels}`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Advance Turf');
});

test('an owner connects Razorpay and sets an advance; a customer pays it on the link; it shows paid', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Tara Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Advance Turf' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // A bot on a fake Telegram bot, live.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Customer care').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Turf Desk');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Turf Desk' })).toBeVisible();
  await page.getByRole('link', { name: 'Publish' }).click();
  await page.getByLabel('Bot token').fill(fakeToken);
  await page.getByRole('button', { name: 'Connect Telegram' }).click();
  await expect(page.getByText(`Connected @mock_${telegramBotId}_bot`)).toBeVisible();
  await page.getByRole('button', { name: 'Go live' }).click();
  await page.getByRole('button', { name: 'Go live anyway' }).click();
  await expect(page.getByText('The bot answers everywhere it is connected.')).toBeVisible();

  // Its Bookings tab: switched on.
  await page
    .getByRole('navigation', { name: 'Bot' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  const takeBookings = page.getByRole('switch', { name: 'Take bookings' });
  await takeBookings.click();
  await expect(takeBookings).toBeChecked();

  // The business's own Razorpay, in test mode: the keys are typed once, then never shown.
  const payments = page.getByTestId('booking-payments');
  await expect(payments.getByText('Not connected', { exact: true })).toBeVisible();
  const connect = payments.getByRole('form', { name: 'Connect Razorpay' });
  await connect.getByLabel('Key id').fill(keys.keyId);
  await connect.getByLabel('Key secret').fill(keys.keySecret);
  await connect.getByLabel('Webhook secret').fill(keys.webhookSecret);
  await connect.getByRole('button', { name: 'Connect Razorpay' }).click();
  await expect(payments.getByText('Connected', { exact: true })).toBeVisible();
  await expect(payments.getByText('Test mode', { exact: true })).toBeVisible();
  await expect(payments).toContainText(`rzp_test_••••${keys.keyId.slice(-4)}`);
  await expect(payments).not.toContainText(keys.keySecret);
  const webhookUrl = await payments.getByRole('textbox', { name: /^Webhook address/ }).inputValue();
  expect(webhookUrl).toMatch(/\/webhooks\/razorpay\/bookings\/[A-Za-z0-9_-]{16,}$/);
  // What the owner does in Razorpay's dashboard: this address, this secret.
  const set = await fetch(`${channels}/_control/razorpay/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keyId: keys.keyId, url: webhookUrl, secret: keys.webhookSecret }),
  });
  expect(set.ok).toBe(true);

  // A court with its own hours, and a game that takes ₹500 ahead.
  await page.getByRole('button', { name: 'Add resource' }).click();
  const resourceForm = page.getByRole('form', { name: 'Add a resource' });
  await resourceForm.getByRole('textbox', { name: /^Name/ }).fill('Turf A');
  await resourceForm.getByRole('button', { name: 'Add resource' }).click();
  await expect(page.getByTestId('booking-resource').filter({ hasText: 'Turf A' })).toBeVisible();
  await page.getByRole('button', { name: 'Add service' }).click();
  const serviceForm = page.getByRole('form', { name: 'Add a service' });
  await serviceForm.getByRole('textbox', { name: /^Name/ }).fill('5-a-side match');
  await serviceForm.getByRole('textbox', { name: /^Price/ }).fill('1200');
  await serviceForm.getByRole('combobox', { name: /^Advance/ }).selectOption('fixed');
  await serviceForm.getByRole('textbox', { name: /^Advance amount/ }).fill('500');
  await serviceForm.getByRole('button', { name: 'Add service' }).click();
  const service = page.getByTestId('booking-service').filter({ hasText: '5-a-side match' });
  await expect(service).toContainText('₹1,200');
  await expect(service).toContainText('Advance ₹500');

  // The customer books in the chat: slots, a hold, YES, then the payment link.
  const asha = telegramCustomer(telegramBotId, 'Asha');
  await asha.agree();
  await asha.write('Can I book a slot tomorrow evening?');
  await asha.receives('label: S1');
  await asha.write('S1');
  await asha.receives('Reply YES to get the payment link');
  await asha.write('yes');
  await asha.receives('Pay the advance of ₹500 here to confirm it:');
  const sent = (await asha.received()).map((m) => m.text ?? '').join('\n');
  const link = /https?:\/\/\S+\/razorpay\/pay\/plink_[A-Za-z0-9]+/.exec(sent)?.[0];
  expect(link).toBeTruthy();

  // Paid on Razorpay's own page (the fake's), with the test card.
  const pay = await page.context().newPage();
  await pay.goto(link!);
  await expect(pay.getByRole('heading', { name: 'Pay ₹500' })).toBeVisible();
  await pay.getByRole('button', { name: /^Pay with test card/ }).click();
  await expect(pay.getByRole('heading', { name: 'Payment successful' })).toBeVisible();
  await pay.close();
  // Razorpay's webhook reached Replyo, which asked Razorpay about the link: booked.
  await asha.receives('Paid ₹500. Booked!');

  // The Bookings page, tomorrow: confirmed and paid.
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  await page.getByRole('button', { name: 'Next day' }).click();
  const card = page.getByTestId('booking-card').filter({ hasText: 'Asha' });
  await expect(card).toContainText('Confirmed');
  await expect(card).toContainText('Paid');
  await card.click();
  const panel = page.getByTestId('booking-panel');
  await expect(panel.getByRole('heading', { name: 'Asha' })).toBeVisible();
  await expect(panel).toContainText('Advance');
  await expect(panel).toContainText('₹500');

  // The owner gives the advance back, from the panel.
  await panel.getByRole('button', { name: 'Refund advance' }).click();
  const confirm = page.getByRole('dialog', { name: 'Refund ₹500 to Asha?' });
  await confirm.getByRole('button', { name: 'Refund', exact: true }).click();
  await expect(
    page.getByText('Refund sent: ₹500 goes back to Asha in 5–7 working days.'),
  ).toBeVisible();
  await expect(panel).toContainText('Refunded');
});
