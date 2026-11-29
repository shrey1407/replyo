/**
 * Bookings end to end (docs/BOOKINGS.md, milestone 1): an owner turns bookings on for a bot,
 * adds a resource and a 60-minute service, books a time from the day grid, is told plainly when
 * the same time on the same resource is already taken, blocks an hour, and cancels the booking.
 * Everything happens tomorrow on the bot's clock (Kolkata), inside the resource's own hours, so
 * the minimum notice and the time the test runs never matter.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `bookings-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Turf');
});

test('an owner sets up bookings, books a time, blocks an hour and cancels the booking', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Tara Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Turf' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  // A bot to take the bookings.
  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Customer care').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Turf Desk');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Turf Desk' })).toBeVisible();

  // Its Bookings tab: switched on.
  await page
    .getByRole('navigation', { name: 'Bot' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  const takeBookings = page.getByRole('switch', { name: 'Take bookings' });
  await expect(takeBookings).not.toBeChecked();
  await takeBookings.click();
  await expect(takeBookings).toBeChecked();
  await expect(page.getByTestId('bookings-switch').getByText('On', { exact: true })).toBeVisible();

  // A resource with hours of its own: the form starts with every day, 9 am to 9 pm.
  await page.getByRole('button', { name: 'Add resource' }).click();
  const resourceForm = page.getByRole('form', { name: 'Add a resource' });
  await resourceForm.getByRole('textbox', { name: /^Name/ }).fill('Turf A');
  await expect(resourceForm.getByLabel('Its own hours')).toBeChecked();
  await expect(resourceForm.getByLabel('Monday opens')).toHaveValue('09:00');
  await resourceForm.getByRole('button', { name: 'Add resource' }).click();
  await expect(page.getByTestId('booking-resource').filter({ hasText: 'Turf A' })).toContainText(
    'Every day 9 am–9 pm',
  );

  // A 60-minute service on it.
  await page.getByRole('button', { name: 'Add service' }).click();
  const serviceForm = page.getByRole('form', { name: 'Add a service' });
  await serviceForm.getByRole('textbox', { name: /^Name/ }).fill('5-a-side match');
  await serviceForm.getByRole('textbox', { name: /^Price/ }).fill('1200');
  await expect(serviceForm.getByRole('spinbutton', { name: /^Duration/ })).toHaveValue('60');
  await expect(serviceForm.getByRole('checkbox', { name: 'Turf A' })).toBeChecked();
  await serviceForm.getByRole('button', { name: 'Add service' }).click();
  const service = page.getByTestId('booking-service').filter({ hasText: '5-a-side match' });
  await expect(service).toContainText('₹1,200');
  await expect(service).toContainText('60 min');

  // The Bookings page, tomorrow.
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  await expect(page.getByRole('heading', { name: 'Bookings', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Next day' }).click();
  await expect(page.getByText('Tomorrow', { exact: true })).toBeVisible();

  // A free time on the grid: 10 am on Turf A, for Asha.
  await page.getByRole('button', { name: 'Add at 10 am on Turf A', exact: true }).click();
  const dialog = page.getByTestId('day-dialog');
  await expect(dialog.getByRole('heading', { name: 'Add booking' })).toBeVisible();
  await expect(dialog.getByLabel('Start time')).toHaveValue('10:00');
  await dialog.getByLabel('Customer name').fill('Asha');
  await dialog.getByLabel('Phone (optional)').fill('+91 98765 43210');
  await dialog.getByRole('button', { name: 'Add booking' }).click();
  await expect(dialog).toBeHidden();
  const asha = page.getByTestId('booking-card').filter({ hasText: 'Asha' });
  await expect(asha).toContainText('Confirmed');
  await expect(asha).toContainText('10–11 am');

  // The same time on the same resource again: taken, and said so plainly.
  await page.getByRole('button', { name: 'Add booking' }).click();
  await expect(dialog.getByRole('heading', { name: 'Add booking' })).toBeVisible();
  await dialog.getByLabel('Start time').fill('10:00');
  await dialog.getByLabel('Customer name').fill('Ravi');
  await dialog.getByRole('button', { name: 'Add booking' }).click();
  await expect(dialog.getByRole('alert')).toContainText(
    'Turf A is already booked at that time. Pick another time',
  );
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('booking-card').filter({ hasText: 'Ravi' })).toHaveCount(0);

  // An hour blocked from the grid: 12 to 1 pm.
  await page.getByRole('button', { name: 'Add at 12 pm on Turf A', exact: true }).click();
  await dialog.getByRole('button', { name: 'Block time' }).click();
  await expect(dialog.getByRole('heading', { name: 'Block time' })).toBeVisible();
  await expect(dialog.getByLabel('Until')).toHaveValue('13:00');
  await dialog.getByLabel('Reason').fill('Maintenance');
  await dialog.getByRole('button', { name: 'Block it' }).click();
  await expect(dialog).toBeHidden();
  const block = page.getByTestId('booking-card').filter({ hasText: 'Maintenance' });
  await expect(block).toContainText('Blocked');
  await expect(block).toContainText('12–1 pm');

  // Asha's booking cancelled from its panel, with a reason.
  await asha.click();
  const panel = page.getByTestId('booking-panel');
  await expect(panel.getByRole('heading', { name: 'Asha' })).toBeVisible();
  await expect(panel).toContainText('₹1,200');
  await panel.getByRole('button', { name: 'Cancel booking' }).click();
  const confirm = page.getByRole('dialog', { name: 'Cancel Asha’s booking?' });
  await confirm.getByLabel('Reason (optional)').fill('Rain expected');
  await confirm.getByRole('button', { name: 'Cancel booking' }).click();
  await expect(page.getByText('Cancelled Asha’s booking. The time is free again.')).toBeVisible();
  await expect(panel).toContainText('Rain expected');
  // Gone from the day, unless cancelled ones are shown.
  await expect(asha).toHaveCount(0);
  await page.getByLabel('Show cancelled').check();
  await expect(asha).toContainText('Cancelled');
  await expect(block).toContainText('Blocked');
});
