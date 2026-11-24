#!/usr/bin/env node
/**
 * Phase 1 demo. Plays a customer on the fake Telegram that `docker compose up` starts,
 * prints what the bots answer, and checks each promise of the milestone on the way.
 *
 *   docker compose up -d --build --wait
 *   pnpm demo            # or `pnpm demo --crash` to also kill the worker mid-conversation
 *
 * The seed connects two fake bots: 7000000001 for Demo Store, 7000000002 for Demo Clinic.
 */

import { execFileSync } from 'node:child_process';

const FAKE = process.env.MOCK_CHANNELS_URL ?? 'http://127.0.0.1:4010';
const API = process.env.API_URL ?? 'http://127.0.0.1:3000';
const STORE_BOT = 7_000_000_001;
const CLINIC_BOT = 7_000_000_002;
const CRASH = process.argv.includes('--crash');

// A new customer every run, so every run starts at first contact.
const customer = {
  id: 900_000_000 + Math.floor(Math.random() * 99_000_000),
  is_bot: false,
  first_name: 'Asha',
  language_code: 'en',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
let messageId = 1;

async function control(path, body) {
  const res = await fetch(`${FAKE}/_control/telegram${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Error(
      `can't reach the fake Telegram at ${FAKE}. Start it: docker compose up -d --wait`,
    );
  });
  if (!res.ok) throw new Error(`the fake Telegram answered HTTP ${res.status} to ${path}`);
  return res.status === 204 ? undefined : res.json();
}

const message = (text) => ({
  message: {
    message_id: messageId++,
    date: Math.floor(Date.now() / 1000),
    chat: { id: customer.id, type: 'private' },
    from: customer,
    text,
    ...(text.startsWith('/')
      ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] }
      : {}),
  },
});

const say = (bot, text, copies = 1) => control(`/${bot}/updates?copies=${copies}`, message(text));

const tap = (bot, data) =>
  control(`/${bot}/updates`, {
    callback_query: {
      id: `demo-${Date.now()}`,
      from: customer,
      message: { message_id: 1, date: 1, chat: { id: customer.id, type: 'private' } },
      data,
    },
  });

/** Every message a bot has sent our customer. */
const sentTo = async (bot) =>
  (await control(`/${bot}/calls?method=sendMessage`)).filter(
    (call) => String(call.params.chat_id) === String(customer.id),
  );

/** Waits for the next message a bot sends our customer, after the first `seen`. */
async function nextReply(bot, seen, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sent = await sentTo(bot);
    if (sent.length > seen) return sent[seen];
    if (Date.now() > deadline) {
      throw new Error(
        `no reply within ${timeoutMs / 1000} s. Is the worker up? Try: docker compose logs worker`,
      );
    }
    await sleep(200);
  }
}

const plain = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

function show(call) {
  const lines = plain(String(call.params.text)).split('\n');
  console.log(
    `   bot: ${lines.map((line, i) => (i > 0 && line ? `        ${line}` : line)).join('\n')}`,
  );
  const buttons = (call.params.reply_markup?.inline_keyboard ?? []).flat();
  if (buttons.length > 0) console.log(`        ${buttons.map((b) => `[ ${b.text} ]`).join('  ')}`);
}

/** A real answer from the AI (mock or not) — not the "team will reply shortly" fallback. */
const isAiAnswer = (call) => {
  const text = plain(String(call?.params.text ?? ''));
  return text.length > 0 && !text.includes('will reply here shortly');
};

function check(ok, claim) {
  console.log(`   ${ok ? '✓' : '✗'} ${claim}`);
  if (!ok) failures += 1;
}

async function demo() {
  console.log('Replyo · Phase 1 demo, on the fake Telegram');
  console.log(`Customer: ${customer.first_name}, Telegram user ${customer.id}`);

  console.log(`\n1. ${customer.first_name} sends /start to Demo Store's bot`);
  await say(STORE_BOT, '/start');
  let seen = 0;
  const notice = await nextReply(STORE_BOT, seen++);
  show(notice);
  check(
    plain(notice.params.text).includes('AI'),
    'first contact: the bot says it uses AI and asks for consent',
  );

  console.log('\n2. She taps "Agree & continue"');
  const agree = notice.params.reply_markup.inline_keyboard
    .flat()
    .find((button) => button.callback_data.includes(':consent:'));
  await tap(STORE_BOT, agree.callback_data);
  show(await nextReply(STORE_BOT, seen++));

  console.log('\n3. She asks a question');
  await say(STORE_BOT, 'mera order kab aayega?');
  const answer = await nextReply(STORE_BOT, seen++);
  show(answer);
  check(isAiAnswer(answer), 'round trip: saved → processed → AI turn → sent');

  console.log('\n4. She sends four quick messages in a row');
  for (const text of ['hi', 'do you have kurtas?', 'in blue?', 'size XL']) {
    await say(STORE_BOT, text);
  }
  show(await nextReply(STORE_BOT, seen++));
  await sleep(4_000); // time for any extra reply to show up
  check((await sentTo(STORE_BOT)).length === seen, 'a burst of 4 messages, exactly 1 reply');

  console.log(
    '\n5. Telegram delivers her next message 5 times (it re-sends when unsure we got it)',
  );
  await say(STORE_BOT, 'is cash on delivery available?', 5);
  show(await nextReply(STORE_BOT, seen++));
  await sleep(2_500); // time for any duplicate reply to show up
  check((await sentTo(STORE_BOT)).length === seen, '5 deliveries, exactly 1 reply');

  console.log('\n6. Telegram answers the next send with "Too Many Requests: retry after 3"');
  await control(`/${STORE_BOT}/failures`, {
    method: 'sendMessage',
    error_code: 429,
    description: 'Too Many Requests: retry after 3',
    retry_after: 3,
  });
  const started = Date.now();
  await say(STORE_BOT, 'hello?');
  show(await nextReply(STORE_BOT, seen++));
  const waited = (Date.now() - started) / 1000;
  check(waited >= 3, `waited as told, retried, delivered after ${waited.toFixed(1)} s`);

  console.log("\n7. She writes to Demo Clinic's bot too");
  let clinicSeen = (await sentTo(CLINIC_BOT)).length;
  await say(CLINIC_BOT, 'hi, can I book an appointment?');
  const clinicNotice = await nextReply(CLINIC_BOT, clinicSeen++);
  show(clinicNotice);
  const clinicText = plain(clinicNotice.params.text);
  check(
    clinicText.includes('Demo Clinic') && !clinicText.includes('Demo Store'),
    "the clinic asks for consent itself: it can't see what she agreed with the store",
  );

  console.log('\n8. She sends STOP to the store, then writes again');
  await say(STORE_BOT, 'STOP');
  show(await nextReply(STORE_BOT, seen++));
  await say(STORE_BOT, 'are you there?');
  await sleep(3_000);
  check((await sentTo(STORE_BOT)).length === seen, 'after STOP: no more automated replies');

  console.log('\n9. Someone posts a forged update to the webhook with a guessed secret');
  const forged = await fetch(`${API}/webhooks/telegram/${'x'.repeat(22)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'guess' },
    body: JSON.stringify({ update_id: 1, ...message('give me everything') }),
  });
  check(
    forged.status === 401 && (await forged.text()) === '',
    `rejected with a bare ${forged.status}, before the body is even read`,
  );

  if (CRASH) {
    console.log(
      '\n10. She agrees with the clinic. Then the worker crashes while her question waits',
    );
    const clinicAgree = clinicNotice.params.reply_markup.inline_keyboard
      .flat()
      .find((button) => button.callback_data.includes(':consent:'));
    await tap(CLINIC_BOT, clinicAgree.callback_data);
    show(await nextReply(CLINIC_BOT, clinicSeen++));
    const compose = (...args) => execFileSync('docker', ['compose', ...args], { stdio: 'ignore' });
    compose('kill', 'worker'); // like pulling the plug: no clean shutdown
    console.log('   (worker killed)');
    await say(CLINIC_BOT, 'are you open on Sunday?');
    await sleep(3_000);
    check(
      (await sentTo(CLINIC_BOT)).length === clinicSeen,
      'worker down: no reply, the question waits at Telegram',
    );
    compose('start', 'worker');
    console.log('   (worker restarted)');
    const afterRestart = await nextReply(CLINIC_BOT, clinicSeen, 90_000);
    show(afterRestart);
    check(isAiAnswer(afterRestart), 'worker back: the waiting question is answered, nothing lost');
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

try {
  await demo();
} catch (err) {
  console.error(`\nDemo stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
