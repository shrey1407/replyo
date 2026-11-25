/**
 * Starts the fake Telegram and fake WhatsApp (apps/mock-channels) in-process on a random
 * port, for integration tests. CI can't use real Telegram, nor WhatsApp at all (D-034).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createMockChannelsApp,
  FakeRazorpay,
  FakeShopify,
  FakeTelegram,
  FakeWhatsApp,
  SampleStore,
} from '../apps/mock-channels/src/app.js';
import { createLogger } from '../packages/observability/src/index.js';

export interface FakeTelegramServer {
  fake: FakeTelegram;
  whatsapp: FakeWhatsApp;
  /** Use as TELEGRAM_API_BASE_URL. */
  baseUrl: string;
  /** Use as META_GRAPH_BASE_URL. */
  graphBaseUrl: string;
  /** Phase 5: a fake Shopify, at `${root}/shopify/<shop>`. */
  shopify: FakeShopify;
  /** Phase 5: a sample store with its own order API, at `${root}/sample-store/api`. */
  sampleStore: SampleStore;
  /** Phase 6: a fake Razorpay, at `${root}/razorpay`. */
  razorpay: FakeRazorpay;
  /** http://127.0.0.1:<port> */
  root: string;
  close: () => Promise<void>;
}

export async function startFakeTelegram(): Promise<FakeTelegramServer> {
  const fake = new FakeTelegram();
  const whatsapp = new FakeWhatsApp();
  const shopify = new FakeShopify();
  const sampleStore = new SampleStore();
  const razorpay = new FakeRazorpay();
  const app = createMockChannelsApp(
    createLogger({ service: 'fake-telegram', level: 'silent' }),
    fake,
    whatsapp,
    shopify,
    sampleStore,
    razorpay,
  );
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  // Its hosted page's links point back at this server.
  razorpay.publicBaseUrl = `http://127.0.0.1:${port}`;
  return {
    fake,
    whatsapp,
    baseUrl: `http://127.0.0.1:${port}/telegram`,
    graphBaseUrl: `http://127.0.0.1:${port}/graph`,
    shopify,
    sampleStore,
    razorpay,
    root: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        fake.reset();
        whatsapp.reset();
        shopify.reset();
        sampleStore.reset();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A token-shaped fake, built at runtime so secret scanners never see one in the repo. */
export const fakeBotToken = (botId: number) => `${botId}:AA${'x'.repeat(33)}`;

/** A unique fake bot ID per call, so test files never collide (bot IDs are globally unique). */
let nextBotId = 6_000_000_000 + Math.floor(Math.random() * 100_000_000);
export const newBotId = () => (nextBotId += 1);

/** A unique fake WhatsApp phone-number ID per call (they are globally unique, like bot IDs). */
let nextPhoneNumberId = 100_000_000_000 + Math.floor(Math.random() * 100_000_000);
export const newPhoneNumberId = () => String((nextPhoneNumberId += 1));
