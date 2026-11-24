/**
 * Owner emails over real SMTP (Phase 5, D-088): the worker's mailer against a tiny SMTP server
 * in this process — the same conversation Mailpit or Amazon SES would have.
 */
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSmtpMailer } from '../src/mailer.js';

interface Received {
  from: string;
  to: string[];
  data: string;
  auth?: string;
}

/** Just enough SMTP: greeting, EHLO (with AUTH PLAIN), MAIL, RCPT, DATA, QUIT. */
function startSmtp(received: Received[]): Promise<Server> {
  const server = createServer((socket: Socket) => {
    let current: Received = { from: '', to: [], data: '' };
    let inData = false;
    let buffer = '';
    socket.write('220 fake-smtp ready\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          received.push(current);
          current = { from: '', to: [], data: '' };
          socket.write('250 2.0.0 queued\r\n');
          continue;
        }
        const at = buffer.indexOf('\r\n');
        if (at < 0) return;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') socket.write('250-fake-smtp\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'AUTH') {
          current.auth = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString('utf8');
          socket.write('235 2.7.0 ok\r\n');
        } else if (verb === 'MAIL') {
          current.from = line;
          socket.write('250 ok\r\n');
        } else if (verb === 'RCPT') {
          current.to.push(line);
          socket.write('250 ok\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') {
          socket.end('221 bye\r\n');
        } else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const received: Received[] = [];
let server: Server;
let port: number;

beforeAll(async () => {
  server = await startSmtp(received);
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('the SMTP mailer', () => {
  it('sends a plain-text email, logging in when the URL has a user', async () => {
    const mailer = createSmtpMailer({
      url: `smtp://alerts%40replyo.example:p%40ss@127.0.0.1:${port}`,
      from: 'Replyo <alerts@replyo.example>',
    });
    await mailer.send({
      to: 'owner@shop.example',
      subject: 'New lead for Kurta Corner: Asha',
      text: 'Name: Asha\nPhone: +919876543210',
    });
    mailer.close();
    const [mail] = received;
    expect(mail?.auth).toBe('\0alerts@replyo.example\0p@ss');
    expect(mail?.from).toContain('alerts@replyo.example');
    expect(mail?.to).toEqual([expect.stringContaining('owner@shop.example')]);
    expect(mail?.data).toContain('Subject: New lead for Kurta Corner: Asha');
    expect(mail?.data).toContain('Phone: +919876543210');
  });

  it('fails within its timeouts when the server is gone', async () => {
    const mailer = createSmtpMailer({ url: 'smtp://127.0.0.1:1', from: 'Replyo <a@b.example>' });
    await expect(mailer.send({ to: 'x@y.example', subject: 's', text: 't' })).rejects.toThrow();
    mailer.close();
  });
});
