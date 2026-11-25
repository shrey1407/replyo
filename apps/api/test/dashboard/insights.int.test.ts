/**
 * Insights and costs through the dashboard's API (Phase 6, D-112, D-113): owners and admins
 * only, the figures with their definitions, and CSV downloads that a spreadsheet can't run as
 * formulas (T-86). Maps to EC-K100 – EC-K106.
 */
import { schema, withTenant } from '@replyo/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDashboard, type DashboardHarness } from './harness.js';

let h: DashboardHarness;
beforeAll(async () => {
  h = await startDashboard();
});
afterAll(() => h.close());

describe('insights', () => {
  it('are for owners and admins, with every figure defined', async () => {
    const shop = await h.newAccount('Numbers Shop');
    const owner = await h.member(shop, 'owner');
    const agent = await h.member(shop, 'agent');
    expect((await agent.client.get('/api/insights')).status).toBe(403);
    const reply = await owner.client.get<{
      days: number;
      totals: { conversations: number };
      definitions: Record<string, string>;
    }>('/api/insights?days=7');
    expect(reply.status).toBe(200);
    expect(reply.body.days).toBe(7);
    expect(reply.body.totals.conversations).toBe(0);
    expect(Object.keys(reply.body.definitions)).toEqual(
      expect.arrayContaining(['conversations', 'aiAlone', 'firstReply', 'helpful']),
    );
    // Odd filters fall back to the defaults rather than failing.
    const odd = await owner.client.get('/api/insights?days=13&botId=nope&channel=fax');
    expect(odd.status).toBe(200);
  });

  it('download as CSVs, with formulas defused', async () => {
    const shop = await h.newAccount('Formula Shop');
    const owner = await h.member(shop, 'owner');
    const bot = await owner.client.post<{ id: string }>('/api/bots', {
      name: '=HYPERLINK("http://x")',
      template: 'qa',
    });
    // Something to show for that bot: reading its content cost a little.
    await withTenant(h.db, shop, (tx) =>
      tx.insert(schema.llmRuns).values({
        tenantId: shop,
        botId: bot.body.id,
        purpose: 'embed',
        provider: 'openai',
        model: 'text-embedding-3-small',
        costMicroUsd: 40,
        latencyMs: 10,
        outcome: 'replied',
      }),
    );
    for (const path of ['/api/insights.csv?days=30', '/api/costs.csv?days=30']) {
      const reply = await owner.client.get<{ raw: string }>(path);
      expect(reply.status, path).toBe(200);
      expect(reply.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(reply.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
      // The decoder drops the byte-order mark; the first header cell is quoted.
      expect(reply.body.raw.startsWith('"')).toBe(true);
    }
    const costs = await owner.client.get<{ raw: string }>('/api/costs.csv?days=30');
    // Starts like a formula: a quote in front keeps spreadsheets from running it.
    expect(costs.body.raw).toContain(`"'=HYPERLINK(""http://x"")","not in a chat"`);
  });
});

describe('costs', () => {
  it('add apps, WhatsApp, its rupee prices and the costliest chats', async () => {
    const shop = await h.newAccount('Costly Shop');
    const owner = await h.member(shop, 'owner');
    const costs = await owner.client.get<{
      byApp: unknown[];
      waRates: unknown[];
      days: unknown[];
    }>('/api/costs?days=7');
    expect(costs.status).toBe(200);
    expect(costs.body).toMatchObject({ byApp: [], days: [] });
    expect(Array.isArray(costs.body.waRates)).toBe(true);
    const chats = await owner.client.get<{ chats: unknown[] }>('/api/costs/chats?days=7');
    expect(chats.body).toEqual({ chats: [] });
  });
});
