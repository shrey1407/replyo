import type { Logger } from '@replyo/observability';
import express, { type Express } from 'express';
import { FakeRazorpay, razorpayFakeRouter } from './razorpay-fake.js';
import { SampleStore, sampleStoreRouter } from './sample-store.js';
import { FakeShopify, shopifyFakeRouter } from './shopify-fake.js';
import { FakeTelegram, telegramFakeRouter } from './telegram-fake.js';
import { FakeWhatsApp, whatsAppFakeRouter } from './whatsapp-fake.js';

/**
 * Fake WhatsApp Cloud API and fake Telegram Bot API, for local development and CI
 * (D-034: CI can't talk to real Telegram, and WhatsApp needs a verified business). Each has a
 * control API that plays the customer and shows what Replyo sent.
 */

const PLACEHOLDER_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Replyo mock channels</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;line-height:1.5">
<h1>Replyo mock channels</h1>
<p>Fake Telegram Bot API at <code>/telegram</code>; fake WhatsApp Cloud API at <code>/graph</code>;
fake Razorpay at <code>/razorpay</code>.</p>
<p>Play the customer: <code>POST /_control/telegram/&lt;bot id&gt;/updates</code> or
<code>POST /_control/whatsapp/&lt;phone number id&gt;/inbound</code>.
See what Replyo sent: <code>GET /_control/telegram/&lt;bot id&gt;/calls</code> or
<code>GET /_control/whatsapp/&lt;phone number id&gt;/calls</code>.</p>
</body></html>`;

export function createMockChannelsApp(
  logger: Logger,
  fakeTelegram: FakeTelegram = new FakeTelegram(logger),
  fakeWhatsApp: FakeWhatsApp = new FakeWhatsApp(logger),
  // Phase 5: order sources — a fake Shopify, and a sample store with its own order API.
  fakeShopify: FakeShopify = new FakeShopify(logger),
  sampleStore: SampleStore = new SampleStore(),
  // Phase 6: a fake Razorpay — the Subscriptions API, a hosted page to pay on, signed webhooks.
  fakeRazorpay: FakeRazorpay = new FakeRazorpay(logger),
): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.on('finish', () => {
      // Route pattern only: these URLs carry (fake) bot tokens.
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
      logger.debug({ method: req.method, route, status: res.statusCode }, 'request');
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/', (_req, res) => {
    res.type('html').send(PLACEHOLDER_PAGE);
  });

  app.use(telegramFakeRouter(fakeTelegram));
  app.use(whatsAppFakeRouter(fakeWhatsApp));
  app.use(shopifyFakeRouter(fakeShopify));
  app.use(sampleStoreRouter(sampleStore));
  app.use(razorpayFakeRouter(fakeRazorpay));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  return app;
}

export { FakeTelegram } from './telegram-fake.js';
export { FakeWhatsApp } from './whatsapp-fake.js';
export { FakeShopify, type FakeShopifyOrder, type ShopSetup } from './shopify-fake.js';
export { SampleStore, type SampleOrder, type SampleStoreMode } from './sample-store.js';
export {
  FakeRazorpay,
  FakeRazorpayRefusal,
  PAYMENT_LINK_RULES,
  type FakeLinkPayment,
  type FakePaymentLink,
  type FakeRazorpayAccount,
  type FakeRefund,
  type FakeSubscription,
  type RazorpayWebhookTarget,
} from './razorpay-fake.js';
