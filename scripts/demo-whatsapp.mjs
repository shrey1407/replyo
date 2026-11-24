#!/usr/bin/env node
/**
 * Phase 1 WhatsApp demo. Plays a customer on the fake WhatsApp that `docker compose up` starts
 * (Demo Store's number), prints what Replyo answers, and checks each promise on the way.
 * WhatsApp is always the fake locally (D-034), so this works whatever Telegram is set to.
 *
 *   docker compose up -d --build --wait
 *   pnpm demo:whatsapp
 */

const FAKE = process.env.MOCK_CHANNELS_URL ?? 'http://127.0.0.1:4010';
const API = process.env.API_URL ?? 'http://127.0.0.1:3000';
const NUMBER = '700000000001'; // Demo Store's fake WhatsApp number (the seed connects it)

// A new customer every run, so every run starts at first contact.
const customer = String(919_000_000_000 + Math.floor(Math.random() * 999_999_999));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

async function control(path, body) {
  const res = await fetch(`${FAKE}/_control/whatsapp/${NUMBER}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Error(
      `can't reach the fake WhatsApp at ${FAKE}. Start it: docker compose up -d --wait`,
    );
  });
  if (!res.ok) throw new Error(`the fake WhatsApp answered HTTP ${res.status} to ${path}`);
  return res.status === 204 ? undefined : res.json();
}

const say = (text, extra = {}) =>
  control('/inbound', { from: customer, name: 'Asha', text, ...extra });

/** Every text message Replyo sent our customer. */
const sentTo = async () =>
  (await control('/calls?method=sendMessage')).filter(
    (call) => call.status === 200 && call.params.type === 'text' && call.params.to === customer,
  );

async function nextReply(seen) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const sent = await sentTo();
    if (sent.length > seen) return sent[seen];
    if (Date.now() > deadline) {
      throw new Error('no reply within 20 s. Is the stack up? Try: docker compose logs worker api');
    }
    await sleep(200);
  }
}

function show(call) {
  const lines = String(call.params.text.body).split('\n');
  console.log(
    `   Replyo: ${lines.map((line, i) => (i > 0 && line ? `           ${line}` : line)).join('\n')}`,
  );
}

function check(ok, claim) {
  console.log(`   ${ok ? '✓' : '✗'} ${claim}`);
  if (!ok) failures += 1;
}

async function demo() {
  console.log("Replyo · WhatsApp demo, on the fake WhatsApp (Demo Store's number)");
  console.log(`Customer: Asha, WhatsApp ${customer}`);

  console.log('\n1. Asha messages the store on WhatsApp for the first time');
  const first = await say('hi, do you have cotton kurtas?');
  let seen = 0;
  const notice = await nextReply(seen++);
  show(notice);
  check(!notice.params.interactive, 'a notice first: it uses AI, no Agree button on WhatsApp');
  const answer = await nextReply(seen++);
  show(answer);
  check(answer.params.text.body.length > 0, 'then the AI answers, in WhatsApp formatting');
  const reads = await control('/calls?method=markRead');
  check(
    reads.some((call) => call.params.message_id === first.id),
    'her message got blue ticks and "typing…" while the AI worked',
  );

  console.log('\n2. She sends three quick messages');
  for (const text of ['also', 'in blue?', 'size L']) await say(text);
  show(await nextReply(seen++));
  await sleep(4_000);
  check((await sentTo()).length === seen, 'a burst of 3 messages, exactly 1 reply');

  console.log("\n3. Meta delivers her next webhook twice (it retries when it isn't sure)");
  const once = await say('is cash on delivery available?');
  await control('/inbound', { from: customer, id: once.id });
  show(await nextReply(seen++));
  await sleep(4_000);
  check((await sentTo()).length === seen, '2 deliveries, exactly 1 reply');

  console.log('\n4. She sends STOP, writes again, then START');
  await say('STOP');
  show(await nextReply(seen++));
  await say('hello?');
  await sleep(4_000);
  check((await sentTo()).length === seen, 'after STOP: no more automated replies');
  await say('START');
  show(await nextReply(seen));

  console.log('\n5. Someone posts a forged webhook with a wrong signature');
  const webhook = await control('/webhook');
  const path = new URL(webhook.url).pathname;
  const forged = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
    },
    body: JSON.stringify({ object: 'whatsapp_business_account', entry: [] }),
  });
  check(
    forged.status === 401,
    `rejected with a bare ${forged.status}: the signature is checked first`,
  );

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

try {
  await demo();
} catch (err) {
  console.error(`\nDemo stopped: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
