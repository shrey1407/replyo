/**
 * Bookings, milestone 3 end to end (docs/BOOKINGS.md §15–§16): an owner sets the bot's
 * reminders and the account's WhatsApp templates in the Bookings tab, books a time by phone (the
 * side panel says no reminders can go: there's no chat), and finds it in Insights' Bookings
 * section, with how full the court was and a CSV. Tomorrow on the bot's clock, inside the court's
 * own hours, so the time the test runs never matters.
 */
import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { failOnDialogs, inviteFirstOwner, stackReady } from './helpers.js';

const email = `reminders-${randomBytes(4).toString('hex')}@e2e-c.replyo.test`;
const password = `e2e-${randomBytes(6).toString('hex')}-pass`;
let inviteLink: string;

test.beforeAll(async () => {
  await stackReady();
  inviteLink = await inviteFirstOwner(email, 'E2E Courts');
});

test('an owner sets reminders and WhatsApp templates, and sees bookings in Insights', async ({
  page,
}) => {
  failOnDialogs(page);
  await page.goto(inviteLink);
  await page.getByLabel('Your name').fill('Nisha Owner');
  await page.getByLabel('Choose a password').fill(password);
  await page.getByRole('button', { name: 'Join E2E Courts' }).click();
  await expect(page.getByRole('heading', { name: 'Bots' })).toBeVisible();

  await page.getByRole('link', { name: 'New bot' }).click();
  await page.getByLabel('Customer care').check();
  await page.getByRole('textbox', { name: /^Name/ }).fill('Court Desk');
  await page.getByRole('button', { name: 'Create bot' }).click();
  await expect(page.getByRole('heading', { name: 'Court Desk' })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Bot' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  await page.getByRole('switch', { name: 'Take bookings' }).click();
  await expect(page.getByRole('switch', { name: 'Take bookings' })).toBeChecked();

  // Reminders: on, 2 hours, unless changed.
  const reminders = page.getByTestId('booking-reminders');
  const dayBefore = reminders.getByRole('checkbox', { name: /Remind them a day before/ });
  const hoursBefore = reminders.getByRole('spinbutton', { name: /hours before/ });
  await expect(dayBefore).toBeChecked();
  await expect(hoursBefore).toHaveValue('2');
  await dayBefore.uncheck();
  await hoursBefore.fill('3');
  await reminders.getByRole('button', { name: 'Save reminders' }).click();
  await expect(reminders.getByText('Saved. Reminders from now on follow it.')).toBeVisible();

  // The account's WhatsApp templates: a name WhatsApp Manager couldn't have is refused here.
  const reminder = page.getByTestId('template-reminder');
  await expect(reminder.getByText('Not set')).toBeVisible();
  await reminder.getByRole('textbox', { name: /Template name/ }).fill('Booking Reminder');
  const saveTemplates = reminders.getByRole('button', { name: 'Save templates' });
  await expect(saveTemplates).toBeDisabled();
  await expect(reminders.getByText(/Reminder template: a name of lowercase letters/)).toBeVisible();
  await reminder.getByRole('textbox', { name: /Template name/ }).fill('booking_reminder');
  await saveTemplates.click();
  await expect(reminders.getByText('Saved for every bot in the account.')).toBeVisible();
  await expect(reminder.getByText('booking_reminder · en')).toBeVisible();
  await reminder.getByText('What to submit to Meta').click();
  await expect(
    reminder.getByText('Reminder: {{1}} {{2}} · {{3}} ({{4}}).', { exact: false }),
  ).toBeVisible();

  // Saved: a reload shows them as set.
  await page.reload();
  await expect(
    page.getByTestId('booking-reminders').getByRole('spinbutton', { name: /hours before/ }),
  ).toHaveValue('3');
  await expect(
    page
      .getByTestId('booking-reminders')
      .getByRole('checkbox', { name: /Remind them a day before/ }),
  ).not.toBeChecked();

  // A court with its own hours, and a 60-minute game on it.
  await page.getByRole('button', { name: 'Add resource' }).click();
  const resourceForm = page.getByRole('form', { name: 'Add a resource' });
  await resourceForm.getByRole('textbox', { name: /^Name/ }).fill('Court 1');
  await resourceForm.getByRole('button', { name: 'Add resource' }).click();
  await expect(page.getByTestId('booking-resource').filter({ hasText: 'Court 1' })).toBeVisible();
  await page.getByRole('button', { name: 'Add service' }).click();
  const serviceForm = page.getByRole('form', { name: 'Add a service' });
  await serviceForm.getByRole('textbox', { name: /^Name/ }).fill('Singles');
  await serviceForm.getByRole('textbox', { name: /^Price/ }).fill('500');
  await serviceForm.getByRole('button', { name: 'Add service' }).click();
  await expect(page.getByTestId('booking-service').filter({ hasText: 'Singles' })).toBeVisible();

  // Tomorrow, 10 am, taken by phone: no chat, so no reminders can go.
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Bookings' })
    .click();
  await page.getByRole('button', { name: 'Next day' }).click();
  await page.getByRole('button', { name: 'Add at 10 am on Court 1', exact: true }).click();
  const dialog = page.getByTestId('day-dialog');
  await dialog.getByLabel('Customer name').fill('Meera');
  await dialog.getByRole('button', { name: 'Add booking' }).click();
  await expect(dialog).toBeHidden();
  await page.getByTestId('booking-card').filter({ hasText: 'Meera' }).click();
  const panel = page.getByTestId('booking-panel');
  const list = panel.getByTestId('booking-reminders-list');
  await expect(list.getByText('No reminders')).toBeVisible();
  await expect(list).toContainText('There’s no chat to send them in');

  // Insights: the booking, made by the team, and how full the court was.
  await page.getByRole('link', { name: 'Insights' }).click();
  const section = page.getByTestId('insights-bookings');
  await expect(section.getByRole('heading', { name: 'Bookings', exact: true })).toBeVisible();
  await expect(section.getByTestId('kpi-bookings-made')).toContainText('1');
  await expect(section.getByTestId('kpi-bookings-made')).toContainText(
    '0 in a chat · 1 by your team',
  );
  await expect(section.getByTestId('booking-resources-table')).toContainText('Court 1');
  await expect(section.getByRole('link', { name: 'Download bookings CSV' })).toHaveAttribute(
    'href',
    '/api/insights/bookings.csv?days=30',
  );
  await section.getByText('What the booking numbers mean').click();
  await expect(section.getByText(/less the blocks/)).toBeVisible();
});
