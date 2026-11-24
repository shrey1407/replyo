/** Postgres SQLSTATE from a pg error, or from a Drizzle error wrapping one. */
export function pgErrorCode(err: unknown): string | undefined {
  const direct = (err as { code?: unknown } | null)?.code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

function pgConstraint(err: unknown): string | undefined {
  const direct = (err as { constraint?: unknown } | null)?.constraint;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { constraint?: unknown } } | null)?.cause?.constraint;
  return typeof cause === 'string' ? cause : undefined;
}

/** True for a unique-constraint violation (optionally a specific constraint). */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  return pgErrorCode(err) === '23505' && (!constraint || pgConstraint(err) === constraint);
}
