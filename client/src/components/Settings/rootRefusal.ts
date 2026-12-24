import { ApiError } from '../../lib/api';

/** The reason the server gave for refusing the root, when it named one. */
export function rootRefusalCode(err: unknown): string | null {
  if (!(err instanceof ApiError) || !Array.isArray(err.errors)) return null;
  const hit = (err.errors as Array<{ field?: unknown; code?: unknown }>).find((e) => e.field === 'worktreeRoot' && typeof e.code === 'string');
  return hit ? String(hit.code) : null;
}
