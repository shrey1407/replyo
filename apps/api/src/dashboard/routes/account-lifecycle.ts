import { once } from 'node:events';
import {
  accountClosingMessage,
  accountExportedMessage,
  accountKeptMessage,
  accountState,
  dashboardLinks,
  getAccountSettings,
  keepAccount,
  ownersOf,
  recordAudit,
  scheduleClosing,
  writeAccountExport,
  type MailMessage,
  type Owner,
} from '@replyo/core';
import { z } from 'zod';
import { member } from '../access.js';
import { Confirm } from '../confirm.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError } from '../http.js';
import { readBody } from '../input.js';

/**
 * The owner's end of an account (Phase 6, D-108): export everything, delete it (30 days to
 * change your mind), keep it after all. Exporting and deleting ask the owner to confirm it's
 * them (D-107); every owner is emailed about each, and the audit log keeps who did it.
 */

/** "Shop Care" → "shop-care", for the file name. */
const slug = (name: string) =>
  name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'account';

export function accountLifecycleRoutes(ctx: DashboardContext): RouteSpec[] {
  const { db } = ctx;
  const links = dashboardLinks(ctx.config.DASHBOARD_URL);

  /** Emails every owner; never holds up the answer, and a failure is only logged. */
  const tellOwners = (owners: Owner[], message: (owner: Owner) => MailMessage) => {
    for (const owner of owners) {
      void ctx.mailer
        .send(message(owner))
        .catch((err: unknown) => ctx.logger.warn({ err }, 'account notice email failed'));
    }
  };

  return [
    {
      method: 'get',
      path: '/api/account/state',
      access: 'account:read',
      async handler(_req, res) {
        res.json(await accountState(db, member(res).tenantId));
      },
    },
    {
      method: 'post',
      path: '/api/account/export',
      access: 'account:own',
      body: 'json',
      limit: { bucket: 'account-export', by: 'user', rule: { max: 5, windowSeconds: 3_600 } },
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const { confirm } = readBody(req, z.object({ confirm: Confirm }).strict());
        await ctx.confirm(req, user, confirm);
        const account = await getAccountSettings(db, tenantId);
        const at = new Date();
        // Written down before anything leaves: if the download stops halfway, it still counts.
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'account.exported',
          targetType: 'account',
          targetId: tenantId,
        });
        tellOwners(await ownersOf(db, tenantId), (owner) =>
          accountExportedMessage({
            to: owner.email,
            name: owner.name,
            accountName: account.name,
            byName: user.name,
            at,
            accountLink: links.account(),
          }),
        );
        res.status(200);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="replyo-${slug(account.name)}-${at.toISOString().slice(0, 10)}.zip"`,
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // The browser went away (closed the tab, lost the connection): stop reading the account.
        const gone = new AbortController();
        const stop = () => {
          if (!res.writableFinished) gone.abort();
        };
        res.on('close', stop);
        if (res.socket?.destroyed) stop();
        // A slow download slows the reading: wait for the socket to drain, never buffer the ZIP.
        const write = async (chunk: Uint8Array) => {
          if (!res.write(chunk)) await once(res, 'drain', { signal: gone.signal });
        };
        try {
          const summary = await writeAccountExport(db, tenantId, write, at, gone.signal);
          ctx.logger.info({ tenant_id: tenantId, ...summary }, 'account exported');
          res.end();
        } catch (err) {
          if (gone.signal.aborted) {
            ctx.logger.info(
              { tenant_id: tenantId },
              'account export stopped: the download was closed',
            );
          } else {
            // The headers are gone: the only honest answer now is a broken download.
            ctx.logger.error({ err, tenant_id: tenantId }, 'account export failed');
          }
          res.destroy();
        }
      },
    },
    {
      method: 'post',
      path: '/api/account/close',
      access: 'account:own',
      body: 'json',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const input = readBody(
          req,
          z.object({ confirm: Confirm, accountName: z.string().trim().max(200) }).strict(),
        );
        const account = await getAccountSettings(db, tenantId);
        if (input.accountName.toLowerCase() !== account.name.trim().toLowerCase()) {
          throw new HttpError(
            400,
            'name_mismatch',
            `Type the account's name, ${account.name}, to confirm.`,
          );
        }
        await ctx.confirm(req, user, input.confirm);
        // Its plan is cancelled at Razorpay first; if that fails, nothing is set (502).
        const closesAt = await scheduleClosing(ctx.billing, tenantId, { userId: user.id });
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'account.close_scheduled',
          targetType: 'account',
          targetId: tenantId,
          details: { closesAt: closesAt.toISOString() },
        });
        tellOwners(await ownersOf(db, tenantId), (owner) =>
          accountClosingMessage({
            to: owner.email,
            name: owner.name,
            accountName: account.name,
            byName: user.name,
            closesAt,
            accountLink: links.account(),
          }),
        );
        res.json({ closesAt });
      },
    },
    {
      method: 'post',
      path: '/api/account/keep',
      access: 'account:own',
      async handler(_req, res) {
        const { tenantId, user } = member(res);
        // Undoing a deletion is never dangerous: no password needed.
        if (!(await keepAccount(db, tenantId))) {
          throw new HttpError(409, 'not_closing', 'This account is not set to be deleted.');
        }
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'account.kept',
          targetType: 'account',
          targetId: tenantId,
        });
        const account = await getAccountSettings(db, tenantId);
        tellOwners(await ownersOf(db, tenantId), (owner) =>
          accountKeptMessage({
            to: owner.email,
            name: owner.name,
            accountName: account.name,
            byName: user.name,
            accountLink: links.account(),
          }),
        );
        res.json({ ok: true });
      },
    },
  ];
}
