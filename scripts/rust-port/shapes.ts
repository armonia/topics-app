/** Pure helpers shared by the probe and the map: one way to name a route and to read a statement. */

const ID_SEGMENT = /^(?:[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{12,}|\d+|.*%3A.*|.*:.*|(?=.*\d)[\w.-]{16,})$/i;

/** `/api/topics/3f2…/messages` -> `/api/topics/:id/messages`; asset files collapse to their folder. */
export function normalizePath(pathname: string): string {
  if (/^\/(assets|icons)\//.test(pathname)) return `${pathname.split("/").slice(0, 2).join("/")}/*`;
  if (/^\/(uploads|media|preview)\//.test(pathname)) return `/${pathname.split("/")[1]}/*`;
  return pathname.split("/").map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment)).join("/");
}

export interface TableAccess { table: string; write: boolean }

const WRITE = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`]?([a-z_][a-z0-9_]*)/gi;
const READ = /\b(?:FROM|JOIN)\s+["`]?([a-z_][a-z0-9_]*)/gi;
/** Words the patterns above can land on that are not tables. */
const NOT_TABLES = new Set(["set", "select", "json_each", "json_tree", "pragma_table_info", "sqlite_master", "sqlite_schema", "dbstat", "excluded"]);

/** Which tables a piece of SQL reads and writes. A table written by it is not also counted as read. */
export function tableAccess(sql: string): TableAccess[] {
  const written = new Set<string>();
  for (const found of sql.matchAll(WRITE)) written.add(found[1]!.toLowerCase());
  const read = new Set<string>();
  for (const found of sql.replace(/\bDELETE\s+FROM\b/gi, "DELETE").matchAll(READ)) read.add(found[1]!.toLowerCase());
  const out: TableAccess[] = [];
  for (const table of written) if (!NOT_TABLES.has(table)) out.push({ table, write: true });
  for (const table of read) if (!written.has(table) && !NOT_TABLES.has(table)) out.push({ table, write: false });
  return out;
}
