/**
 * One page of a list route (FEEDCOST-06): no list answer weighs more than
 * `LIST_BODY_CAP_BYTES`, however much data there is behind it.
 *
 * A reader asks with `from=<offset>` and follows `next`; without `from` the
 * route answers as it always did, so an older client keeps every row.
 * Mirrored by `native/server-core/src/page.rs`.
 */

/**
 * The ceiling of one list body, held by `server/routes/list-size.contract.test.ts`.
 * @knipignore read by that test: the product only needs the page size under it.
 */
export const LIST_BODY_CAP_BYTES = 256 * 1024;
/** What the rows of one page may weigh: the ceiling minus room for the envelope. */
export const LIST_PAGE_BYTES = 240 * 1024;
/** Pages are cut by count first, so a row that grows does not move every later page. */
export const LIST_PAGE_ROWS = 100;

/** `?from=` as an offset, or undefined for "not paged" (absent or not an offset). */
export function parseFrom(raw: string | null): number | undefined {
  if (raw === null || !/^\d{1,9}$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

const encoder = new TextEncoder();
const bytesOf = (row: unknown): number => encoder.encode(JSON.stringify(row)).byteLength + 1;

/** The rows of the page that starts at `from`; `next` is null on the last one.
 *  A page always holds a row, so a reader always moves forward. */
export function takePage<T>(rows: readonly T[], from: number): { rows: T[]; next: number | null } {
  let end = from;
  let size = 0;
  while (end < rows.length && end - from < LIST_PAGE_ROWS) {
    size += bytesOf(rows[end]);
    if (size > LIST_PAGE_BYTES && end > from) break;
    end++;
  }
  return { rows: rows.slice(from, end), next: end < rows.length ? end : null };
}

/** The newest rows that fit one page, oldest first as they came. */
export function fitNewest<T>(rows: readonly T[]): T[] {
  let start = rows.length;
  let size = 0;
  while (start > 0) {
    size += bytesOf(rows[start - 1]);
    if (size > LIST_PAGE_BYTES && start < rows.length) break;
    start--;
  }
  return rows.slice(start);
}
