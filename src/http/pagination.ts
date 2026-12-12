import { invalidRequest } from '../errors.js';

/** Opaque cursors: callers can't construct or depend on their contents. */
export function encodeCursor(seq: number): string {
  return Buffer.from(JSON.stringify({ s: seq })).toString('base64url');
}

export function decodeCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { s?: unknown };
    if (typeof parsed.s === 'number' && Number.isSafeInteger(parsed.s) && parsed.s > 0) return parsed.s;
  } catch {
    // fall through
  }
  throw invalidRequest('cursor_invalid', 'Invalid pagination cursor', 'starting_after');
}

export interface Page<T> {
  object: 'list';
  data: T[];
  has_more: boolean;
  next_cursor: string | null;
}

/** `rows` must be fetched with LIMIT limit + 1, newest first. */
export function toPage<R extends { seq: number }, T>(rows: R[], limit: number, map: (r: R) => T): Page<T> {
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  return {
    object: 'list',
    data: pageRows.map(map),
    has_more: hasMore,
    next_cursor: hasMore ? encodeCursor(pageRows[pageRows.length - 1]!.seq) : null,
  };
}
