import {
  exportContact,
  HANDLE_PATTERN,
  privacyFacts,
  recordAudit,
  requestContactErasure,
} from '@replyo/core';
import { enqueueErasure, type PrivacyQueue } from '@replyo/queue';
import { member } from '../access.js';
import type { DashboardContext, RouteSpec } from '../context.js';
import { HttpError } from '../http.js';
import { idParam } from '../input.js';

/**
 * People's data rights (SECURITY.md §7.3): each bot's public privacy notice, and — for owners
 * and admins — exporting one person's data and deleting it on their behalf.
 */
export function privacyRoutes(ctx: DashboardContext, queue: PrivacyQueue): RouteSpec[] {
  const { db, pool } = ctx;

  return [
    {
      // Public: Telegram's privacy-policy link and every first-contact notice point here.
      method: 'get',
      path: '/api/public/bots/:handle/privacy',
      access: 'public',
      limit: { bucket: 'privacy-page', by: 'ip', rule: { max: 120, windowSeconds: 60 } },
      async handler(req, res) {
        const handle = String(req.params.handle);
        const facts = HANDLE_PATTERN.test(handle)
          ? await privacyFacts(pool, db, handle)
          : undefined;
        if (!facts) throw new HttpError(404, 'not_found', 'There is no bot here.');
        res.setHeader('cache-control', 'public, max-age=300');
        res.json(facts);
      },
    },
    {
      // "What data do you have about me?" (EC-J09): a file to share with the person.
      method: 'get',
      path: '/api/contacts/:contactId/export',
      access: 'privacy:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const contactId = idParam(req, 'contactId', 'That person');
        const data = await exportContact(db, tenantId, contactId);
        if (!data) throw new HttpError(404, 'not_found', 'That person was not found.');
        await recordAudit(db, {
          tenantId,
          actorUserId: user.id,
          action: 'contact.exported',
          targetType: 'contact',
          targetId: contactId,
        });
        res.setHeader('cache-control', 'no-store');
        res.setHeader(
          'content-disposition',
          `attachment; filename="replyo-data-${contactId}.json"`,
        );
        res.json(data);
      },
    },
    {
      // The business deletes a person's data for them, e.g. after a phone call (§7.3).
      method: 'post',
      path: '/api/contacts/:contactId/erase',
      access: 'privacy:manage',
      async handler(req, res) {
        const { tenantId, user } = member(res);
        const contactId = idParam(req, 'contactId', 'That person');
        const request = await requestContactErasure(db, {
          tenantId,
          contactId,
          pepper: ctx.config.IDENTITY_HASH_PEPPER,
          requestedBy: user.id,
        });
        if (!request) throw new HttpError(404, 'not_found', 'That person was not found.');
        try {
          await enqueueErasure(queue, { tenantId, requestId: request.requestId });
        } catch (err) {
          // Saved is what matters: the worker's sweep finds it within a minute (D-003).
          res.locals.log?.warn({ err }, 'erasure saved but not queued');
        }
        ctx.live.toAccount(tenantId, 'conversation.updated', { contactId });
        res.status(202).json({ requestId: request.requestId, alsoErases: request.alsoErases });
      },
    },
  ];
}
