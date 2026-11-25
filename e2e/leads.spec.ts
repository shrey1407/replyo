import { expect, test } from '@playwright/test';
import { inAccount, schema } from './database.js';
import { stack } from './stack-info.js';

/**
 * Phase 5's done-when "a lead-capture bot on a link page saves a lead, and the owner gets the
 * email" (D-087, D-088): the bot asks under the consent line Replyo writes, saves the details
 * only after the person answers, and the worker's housekeeping job emails the owner.
 */

interface Email {
  to: string;
  subject: string;
  text: string;
}

test('a lead-capture bot on its link page saves a lead, and the owner gets the email', async ({
  page,
}) => {
  const { api, leadHandle, leadAccount, mailbox } = stack();
  // A batch name and a mobile number of this test's own (an Indian mobile starts with 6–9),
  // so its lead is told apart from other runs'.
  const batch = `b${Math.random().toString(36).slice(2, 7)}`;
  const digits = `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const phone = `+91${digits}`;
  const ours = async () =>
    (await inAccount(leadAccount, (tx) => tx.select().from(schema.leads))).filter((lead) =>
      lead.interest?.includes(batch),
    );

  await page.goto(`${api}/c/${leadHandle}`);
  await expect(
    page.getByText("Hi! I'm the assistant for Spoken English Academy. How can I help?"),
  ).toBeVisible();
  const input = page.getByLabel('Your message');
  const log = page.getByRole('log');

  await input.fill(`I'm interested in the spoken English course, batch ${batch}`);
  await input.press('Enter');
  // Under the AI's ask, the consent line Replyo writes (D-087).
  await expect(
    log.getByText(
      'Your name and number will be shared only with Spoken English Academy, so they can contact you about this.',
    ),
  ).toBeVisible();
  // The ask is recorded, and nothing personal is kept before it's answered.
  expect(await ours()).toEqual([
    expect.objectContaining({ status: 'asked', name: null, phoneE164: null, email: null }),
  ]);

  await input.fill(`Kabir here, ${digits.slice(0, 5)} ${digits.slice(5)}`);
  await input.press('Enter');
  await expect(log.getByText(/status: saved/)).toBeVisible();

  // Saved, with the consent line's version and time (what the owner's leads list shows).
  const [lead] = await ours();
  expect(lead).toMatchObject({ status: 'saved', phoneE164: phone, consentVersion: 1 });
  expect(lead!.consentedAt).toBeInstanceOf(Date);

  // The owner's email: written to the outbox with the lead, sent by the worker's housekeeping
  // job, which marks it sent once the mail server took it.
  await expect
    .poll(
      async () => {
        const rows = await inAccount(leadAccount, (tx) => tx.select().from(schema.notifications));
        const notification = rows.find((n) => n.subjectId === lead!.id);
        return notification && `${notification.kind} ${notification.status}`;
      },
      { message: 'the owner email, sent', timeout: 15_000 },
    )
    .toBe('lead sent');
  const sent = (await fetch(mailbox).then((r) => r.json())) as Email[];
  const email = sent.find((e) => e.subject.includes(phone));
  expect(email).toMatchObject({
    to: 'owner@academy.example',
    subject: `New lead for Spoken English Academy: ${phone}`,
  });
  expect(email!.text).toContain(`Phone: ${phone}`);
  expect(email!.text).toContain('Chat: the web chat');
});
