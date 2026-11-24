import { isUuid } from '@replyo/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { HttpError } from './http.js';

/**
 * Every input is checked against a strict schema: unknown fields are refused, so a request
 * can't set what the form doesn't offer (mass assignment, T-13).
 */
export function readBody<T extends z.ZodType>(req: Request, schema: T): z.output<T> {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw new HttpError(400, 'invalid_input', `${where}${issue?.message ?? 'invalid input'}`);
  }
  return result.data;
}

/** A UUID route parameter; anything else is simply not found (no hints, EC-I01). */
export function idParam(req: Request, name: string, what = 'That'): string {
  const value = req.params[name];
  if (!isUuid(value)) throw new HttpError(404, 'not_found', `${what} was not found.`);
  return value;
}

export const Email = z.string().trim().toLowerCase().pipe(z.email().max(320));
