import { MockLlmProvider, type LlmRequest } from '@replyo/llm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness, type TestMember } from './harness.js';

/**
 * The in-app assistant's api (D-117): it only talks to the AI. It offers each role the actions
 * that role may take, checks what the AI proposes without running any of it, marks the risky
 * ones for the browser to confirm, and keeps tokens and keys away from the AI.
 */

let h: DashboardHarness;
let script: (request: LlmRequest) => unknown = () => ({ reply: 'Hello!' });
const llm = new MockLlmProvider({ respond: (request) => script(request) });
let owner: TestMember;
let admin: TestMember;
let agent: TestMember;

const turn = (text: string, extra: Record<string, unknown> = {}) => ({
  messages: [{ role: 'user', content: text }],
  ...extra,
});
const lastRequest = () => llm.requests.at(-1)!;
const toolNames = () => (lastRequest().tools ?? []).map((t) => t.name).sort();

interface Proposed {
  name: string;
  args?: Record<string, unknown>;
  error?: string;
  confirm?: boolean;
}

beforeAll(async () => {
  h = await startDashboard({ llm });
  const tenantId = await h.newAccount('Assistant Bakery');
  owner = await h.member(tenantId, 'owner');
  admin = await h.member(tenantId, 'admin');
  agent = await h.member(tenantId, 'agent');
});
afterAll(async () => {
  await h.close();
});

describe('the in-app assistant (D-117)', () => {
  it('needs a signed-in member', async () => {
    const reply = await h.client().post('/api/assistant/turn', turn('hi'));
    expect(reply.status).toBe(401);
  });

  it('answers in words, and offers each role only the actions it may take', async () => {
    script = () => ({ reply: '  Hello!  ' });
    const answer = await owner.client.post('/api/assistant/turn', turn('hi', { page: '/' }));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ reply: 'Hello!', secretRemoved: false });
    expect(toolNames()).toEqual([
      'add_allowed_website',
      'add_qa_pairs',
      'add_text',
      'add_website_content',
      'bot_status',
      'create_bot',
      'delete_bot',
      'get_website_code',
      'open_page',
      'rename_bot',
      'set_bot_status',
    ]);
    expect(lastRequest().system).toContain('Their role in this account: owner');
    expect(lastRequest().system).toContain('They are on the page: /');

    // Admins can't connect channels or delete bots; agents only look things up and move around.
    await admin.client.post('/api/assistant/turn', turn('hi'));
    expect(toolNames()).not.toContain('add_allowed_website');
    expect(toolNames()).not.toContain('get_website_code');
    expect(toolNames()).not.toContain('delete_bot');
    expect(toolNames()).toContain('create_bot');
    expect(toolNames()).toContain('rename_bot');
    await agent.client.post('/api/assistant/turn', turn('hi'));
    expect(toolNames()).toEqual(['bot_status', 'open_page']);
  });

  it("tells the AI about the person's bots, as context only", async () => {
    script = () => ({ reply: 'ok' });
    const bot = {
      id: '0b9a4c56-8a3e-4a55-9b1e-1f0c2a3d4e5f',
      name: 'Bakery Help',
      status: 'draft',
      type: 'qa',
      contentReady: 2,
    };
    await owner.client.post('/api/assistant/turn', turn('what next?', { bots: [bot] }));
    expect(lastRequest().system).toContain(
      `- Bakery Help (bot_id ${bot.id}; qa; draft; 2 content sources ready)`,
    );
  });

  it('checks what the AI proposes without running it, and marks the risky actions', async () => {
    const botId = '0b9a4c56-8a3e-4a55-9b1e-1f0c2a3d4e5f';
    script = () => ({
      toolCalls: [
        { name: 'create_bot', arguments: { name: 'Bakery Help', type: 'qa' } },
        { name: 'set_bot_status', arguments: { bot_id: botId, status: 'live' } },
        { name: 'delete_bot', arguments: { bot_id: botId } },
        { name: 'add_text', arguments: { bot_id: 'not-a-bot', title: 'Hours', text: '9 to 5' } },
        { name: 'delete_everything', arguments: {} },
        { name: 'open_page', arguments: '{oops' },
      ],
    });
    const answer = await owner.client.post<{ toolCalls: Proposed[] }>(
      '/api/assistant/turn',
      turn('make a bot and put it live'),
    );
    expect(answer.status).toBe(200);
    expect(answer.body.toolCalls).toMatchObject([
      { name: 'create_bot', args: { name: 'Bakery Help', type: 'qa' } },
      { name: 'set_bot_status', args: { bot_id: botId, status: 'live' }, confirm: true },
      { name: 'delete_bot', args: { bot_id: botId }, confirm: true },
      { name: 'add_text', error: expect.stringMatching(/^Invalid arguments: bot_id/) as unknown },
      { name: 'delete_everything', error: 'That action is not available to you here.' },
      { name: 'open_page', error: 'The arguments were not valid JSON.' },
    ]);
    expect(answer.body.toolCalls[0]).not.toHaveProperty('confirm');
    // Proposing is all the api does: the browser runs the calls through the ordinary routes.
    const bots = await owner.client.get<{ bots: unknown[] }>('/api/bots');
    expect(bots.body.bots).toEqual([]);

    // An action the role doesn't have is refused even when the AI asks for it.
    script = () => ({ toolCalls: [{ name: 'create_bot', arguments: { name: 'X', type: 'qa' } }] });
    const fromAgent = await agent.client.post<{ toolCalls: Proposed[] }>(
      '/api/assistant/turn',
      turn('make a bot'),
    );
    expect(fromAgent.body.toolCalls).toMatchObject([
      { name: 'create_bot', error: 'That action is not available to you here.' },
    ]);
    script = () => ({ toolCalls: [{ name: 'delete_bot', arguments: { bot_id: botId } }] });
    const fromAdmin = await admin.client.post<{ toolCalls: Proposed[] }>(
      '/api/assistant/turn',
      turn('delete it'),
    );
    expect(fromAdmin.body.toolCalls).toMatchObject([
      { name: 'delete_bot', error: 'That action is not available to you here.' },
    ]);
  });

  it('checks a rename: a new name or a well-formed handle, and nothing risky to confirm', async () => {
    const botId = '0b9a4c56-8a3e-4a55-9b1e-1f0c2a3d4e5f';
    script = () => ({
      toolCalls: [
        { name: 'rename_bot', arguments: { bot_id: botId, name: '  Amazon Bot ' } },
        { name: 'rename_bot', arguments: { bot_id: botId, handle: 'Amazon-Bot' } },
        { name: 'rename_bot', arguments: { bot_id: botId, handle: 'amazon bot' } },
        { name: 'rename_bot', arguments: { bot_id: botId } },
      ],
    });
    const answer = await owner.client.post<{ toolCalls: Proposed[] }>(
      '/api/assistant/turn',
      turn('rename it to Amazon Bot'),
    );
    expect(answer.body.toolCalls).toMatchObject([
      { name: 'rename_bot', args: { bot_id: botId, name: 'Amazon Bot' } },
      { name: 'rename_bot', args: { bot_id: botId, handle: 'amazon-bot' } },
      { name: 'rename_bot', error: expect.stringMatching(/^Invalid arguments: handle/) as unknown },
      { name: 'rename_bot', error: 'Invalid arguments: input needs a new name or handle.' },
    ]);
    expect(answer.body.toolCalls[0]).not.toHaveProperty('confirm');
    // The AI is told what a handle is, and when it can't change.
    const rename = lastRequest().tools?.find((t) => t.name === 'rename_bot');
    expect(rename?.description).toContain('Change the handle only when the person asks');
    expect(lastRequest().system).toContain('Handle: the name in a bot');
  });

  it('keeps tokens and keys away from the AI', async () => {
    script = () => ({ reply: 'Tokens go into the form on Publish.' });
    // Built at runtime so secret scanners never see a token-shaped literal in the repo.
    const token = ['8123456789', `AA${'x'.repeat(33)}`].join(':');
    const answer = await owner.client.post('/api/assistant/turn', turn(`my token is ${token}`));
    expect(answer.body).toMatchObject({ secretRemoved: true });
    const sent = JSON.stringify(lastRequest().messages);
    expect(sent).not.toContain(token);
    expect(sent).toContain('[secret removed]');
  });

  it('sends tool results back, and stops offering tools after six rounds', async () => {
    script = () => ({ reply: 'Done.' });
    const messages: Record<string, unknown>[] = [{ role: 'user', content: 'do a lot' }];
    for (let i = 0; i < 6; i += 1) {
      messages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ id: `c${i}`, name: 'open_page', arguments: '{"page":"help"}' }],
      });
      messages.push({ role: 'tool', toolCallId: `c${i}`, content: '{"ok":true}' });
    }
    await owner.client.post('/api/assistant/turn', { messages });
    expect(lastRequest().toolChoice).toBe('none');
    expect(lastRequest().messages.at(-1)).toEqual({
      role: 'tool',
      toolCallId: 'c5',
      content: '{"ok":true}',
    });
    await owner.client.post('/api/assistant/turn', { messages: messages.slice(0, 3) });
    expect(lastRequest().toolChoice).toBe('auto');
  });

  it('starts a cut history at a person’s message, never at a tool result', async () => {
    script = () => ({ reply: 'ok' });
    await owner.client.post('/api/assistant/turn', {
      messages: [
        { role: 'tool', toolCallId: 'old', content: '{"ok":true}' },
        { role: 'user', content: 'and now?' },
      ],
    });
    expect(lastRequest().messages).toEqual([{ role: 'user', content: 'and now?' }]);
  });

  it('says so when the AI is down, and refuses a malformed turn', async () => {
    llm.failNext('timeout');
    const down = await owner.client.post('/api/assistant/turn', turn('hi'));
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ error: 'assistant_unavailable' });

    expect((await owner.client.post('/api/assistant/turn', { messages: [] })).status).toBe(400);
    expect(
      (await owner.client.post('/api/assistant/turn', { ...turn('hi'), extra: true })).status,
    ).toBe(400);
  });
});
