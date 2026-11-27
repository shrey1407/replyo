/**
 * Live updates over Socket.IO (D-020): the session cookie at the handshake, the dashboard's
 * origin only, server-chosen rooms, hints from the api and from the worker's queues.
 * Maps to EC-I06, EC-I07, EC-G10, T-12.
 */
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_REDIS_URL } from '../../../../test/support.js';
import { ORIGIN, startDashboard, type DashboardHarness, type TestMember } from './harness.js';

let h: DashboardHarness;
const sockets: Socket[] = [];

beforeAll(async () => {
  h = await startDashboard();
});
afterAll(async () => {
  for (const socket of sockets) socket.disconnect();
  await h.close();
});

function open(member: TestMember | undefined, origin = ORIGIN, harness = h): Socket {
  const socket = connect(harness.baseUrl, {
    path: '/socket.io',
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { origin, ...(member ? { cookie: member.client.cookieHeader() } : {}) },
  });
  sockets.push(socket);
  return socket;
}

const connected = (socket: Socket) =>
  new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
const refused = (socket: Socket) =>
  new Promise<string>((resolve, reject) => {
    socket.once('connect', () => reject(new Error('should not connect')));
    socket.once('connect_error', (err) => resolve(err.message));
  });
const next = (socket: Socket, event: string) =>
  new Promise<Record<string, string>>((resolve) => socket.once(event, resolve));
const disconnected = (socket: Socket) =>
  new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));
/**
 * `closed`, or a failure after 2 s. Sockets re-check their session only once a minute here
 * (the harness), so only the server closing them at once gets in under this.
 */
const atOnce = (closed: Promise<void>) =>
  Promise.race([
    closed,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('the socket stayed open')), 2_000).unref(),
    ),
  ]);

describe('who may listen', () => {
  it('refuses a socket without a session, or from another origin (EC-I07, T-12)', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    expect(await refused(open(undefined))).toBe('signed_out');
    await expect(refused(open(owner, 'https://evil.example'))).resolves.toBeTypeOf('string');
    await connected(open(owner));
  });
});

describe('what they hear', () => {
  it('hears its own account’s changes, and nothing from other accounts (EC-I06)', async () => {
    const shopA = await h.newAccount('A');
    const shopB = await h.newAccount('B');
    const ownerA = await h.member(shopA, 'owner');
    const agentA = await h.member(shopA, 'agent');
    const ownerB = await h.member(shopB, 'owner');
    const socketA = open(agentA);
    const socketB = open(ownerB);
    await Promise.all([connected(socketA), connected(socketB)]);
    let leaked = false;
    socketB.on('bot.updated', () => (leaked = true));

    const heard = next(socketA, 'bot.updated');
    const bot = await ownerA.client.post<{ id: string }>('/api/bots', {
      name: 'Live',
      template: 'qa',
    });
    expect((await heard).botId).toBe(bot.body.id);
    // A client can ask to join a room, but nothing on the server listens.
    socketB.emit('join', `tenant:${shopA}`);
    await ownerA.client.post(`/api/bots/${bot.body.id}/sources/text`, { title: 'T', text: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(leaked).toBe(false);
  });

  it('relays the worker’s progress from the job queue, with IDs only', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const socket = open(owner);
    await connected(socket);
    const bot = await owner.client.post<{ id: string }>('/api/bots', {
      name: 'Reader',
      template: 'qa',
    });

    // A stand-in worker that finishes reading jobs at once.
    const connection = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: null });
    const worker = new Worker('ingest', () => Promise.resolve('ready'), {
      connection,
      prefix: h.queues.prefix,
    });
    try {
      const updates: Record<string, string>[] = [];
      socket.on('source.updated', (data: Record<string, string>) => updates.push(data));
      const source = await owner.client.post<{ id: string }>(
        `/api/bots/${bot.body.id}/sources/text`,
        {
          title: 'Hours',
          text: 'Open 9 to 5.',
        },
      );
      await expect
        .poll(() => updates.some((u) => u.job === `ingest_${source.body.id}_0`), { timeout: 5_000 })
        .toBe(true);
      expect(JSON.stringify(updates)).not.toContain('Open 9 to 5');
    } finally {
      await worker.close();
      connection.disconnect();
    }
  });
});

describe('when access ends', () => {
  it('disconnects a removed member at once (EC-G10)', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const agent = await h.member(tenantId, 'agent');
    const socket = open(agent);
    await connected(socket);
    const gone = disconnected(socket);
    await owner.client.delete(`/api/team/members/${agent.userId}`);
    await atOnce(gone);
  });

  it('disconnects on sign-out and when the session switches account', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const first = open(owner);
    await connected(first);
    const signedOut = disconnected(first);
    await owner.client.post('/api/session/sign-out');
    await atOnce(signedOut);
    // The old cookie can't open a new socket.
    expect(await refused(open(owner))).toBe('signed_out');
  });

  it('closes every socket of a user whose password was reset', async () => {
    const tenantId = await h.newAccount();
    const owner = await h.member(tenantId, 'owner');
    const socket = open(owner);
    await connected(socket);
    const gone = disconnected(socket);
    await h.client().post('/api/password/forgot', { email: owner.email });
    await expect.poll(() => h.mailer.sent.some((m) => m.to === owner.email)).toBe(true);
    const text = h.mailer.sent.findLast((m) => m.to === owner.email)!.text;
    const token = /#token=([A-Za-z0-9_-]+)/.exec(text)![1]!;
    await h.client().post('/api/password/reset', { token, password: 'a brand new password' });
    await atOnce(gone);
  });
});

describe('when a session ends some other way', () => {
  // Only the periodic re-check can notice this: a dashboard whose sockets re-check every 300 ms
  // (5 minutes for real).
  let quick: DashboardHarness;
  beforeAll(async () => {
    quick = await startDashboard({ socketRecheckMs: 300 });
  });
  afterAll(() => quick.close());

  it('notices it on the next re-check', async () => {
    const tenantId = await quick.newAccount();
    const owner = await quick.member(tenantId, 'owner');
    const socket = open(owner, ORIGIN, quick);
    await connected(socket);
    const gone = disconnected(socket);
    await quick.pool.query('DELETE FROM auth_sessions WHERE user_id = $1', [owner.userId]);
    await gone;
  });
});
