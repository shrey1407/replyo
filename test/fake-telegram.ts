/**
 * Starts the fake Telegram (apps/mock-channels) in-process on a random port, for
 * integration tests. CI can't use real Telegram (D-034).
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMockChannelsApp, FakeTelegram } from '../apps/mock-channels/src/app.js';
import { createLogger } from '../packages/observability/src/index.js';

export interface FakeTelegramServer {
  fake: FakeTelegram;
  /** Use as TELEGRAM_API_BASE_URL. */
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startFakeTelegram(): Promise<FakeTelegramServer> {
  const fake = new FakeTelegram();
  const app = createMockChannelsApp(
    createLogger({ service: 'fake-telegram', level: 'silent' }),
    fake,
  );
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    fake,
    baseUrl: `http://127.0.0.1:${port}/telegram`,
    close: () =>
      new Promise<void>((resolve) => {
        fake.reset();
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
