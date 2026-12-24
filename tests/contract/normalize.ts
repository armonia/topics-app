/** What makes two answers of two servers comparable: identifiers, clocks and scratch paths are replaced. */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HEX = /\b[0-9a-f]{7,64}\b/g;
const ISO = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g;

/**
 * A date keeps its form and loses its value: "T" or a space, the fraction and the zone are part of the contract.
 * UTC is one form: git writes it `+00:00` or `Z` depending on its version, not on the server being judged.
 */
const timeForm = (date: string): string => `<time ${date.replace(/\+00:00$/, "Z").replace(/\d/g, "d")}>`;

export function normalizeString(value: string, scratch: string[]): string {
  let out = value;
  for (const path of scratch) out = out.split(path).join("<scratch>");
  // A session key is `topic:` plus eight hex digits, which can all be figures: matched by its form, not by its letters.
  // What one run of one server names after its clock: an upload, and the commit git reports.
  out = out.replace(/\b1\d{12}(?=-)/g, "<ms>").replace(/\[([\w./-]+) [0-9a-f]{7,40}\]/g, "[$1 <hex>]");
  return out.replace(UUID, "<uuid>").replace(/\btopic:[0-9a-f]{8}\b/g, "topic:<id>").replace(ISO, timeForm).replace(HEX, (run) => (/\d/.test(run) && /[a-f]/.test(run) ? "<hex>" : run));
}

/** A clock keeps its unit: epoch milliseconds, epoch seconds, or a small figure such as a duration. */
const unitOf = (figure: number): string => (figure > 1e11 ? "<ms>" : figure > 1e9 ? "<s>" : "<n>");

/** Fields that name one run of one server: its boot, its clocks. */
function perRun(key: string, item: unknown): string | null {
  if (key === "boot" && typeof item === "string") return "<boot>";
  // "12 months ago" of a commit with a fixed date: it changes with the day the suite runs.
  if (key === "ago" && typeof item === "string") return "<ago>";
  return /(Ms|_ms|mtime|At|_at|etag|rev)$/.test(key) && typeof item === "number" ? unitOf(item) : null;
}

export function normalize(value: unknown, scratch: string[]): unknown {
  if (typeof value === "string") return normalizeString(value, scratch);
  if (typeof value === "number") return value > 1e11 ? "<ms>" : value;
  if (Array.isArray(value)) return value.map((item) => normalize(item, scratch));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .map(([key, item]) => [normalizeString(key, scratch), perRun(key, item) ?? normalize(item, scratch)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  return value;
}

/** The types of an answer, without its values: for figures that belong to the machine, not to the server. */
export function shapeOf(value: unknown): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return mergeAll(value.map(shapeOf));
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [normalizeString(key, []), shapeOf(item)]));
  }
  return typeof value;
}

/** The key of a place that answered with more than one type. */
const EITHER = "<either>";

const kindOf = (value: unknown): "list" | "record" | "name" => (Array.isArray(value) ? "list" : value && typeof value === "object" ? "record" : "name");

const alternatives = (value: unknown): unknown[] =>
  kindOf(value) === "record" && EITHER in (value as object) ? (value as { [EITHER]: unknown[] })[EITHER] : [value];

/**
 * One shape for two. The result does not depend on the order the items came in:
 * unions stay flat and sorted, lists merge their items, records their fields.
 */
function merge(a: unknown, b: unknown): unknown {
  const out: unknown[] = [];
  for (const next of [...alternatives(a), ...alternatives(b)]) {
    const kind = kindOf(next);
    const at = out.findIndex((seen) => (kind === "name" ? seen === next : kindOf(seen) === kind));
    if (at < 0) out.push(next);
    else if (kind === "list") out[at] = mergeAll([...(out[at] as unknown[]), ...(next as unknown[])]);
    else if (kind === "record") out[at] = mergeRecords(out[at] as Record<string, unknown>, next as Record<string, unknown>);
  }
  return out.length === 1 ? out[0] : { [EITHER]: out.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)) };
}

const mergeAll = (items: unknown[]): unknown[] => (items.length ? [items.reduce(merge)] : []);

function mergeRecords(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return Object.fromEntries(keys.map((key) => [key, !(key in a) ? b[key] : !(key in b) ? a[key] : merge(a[key], b[key])]));
}

/**
 * Fields of a shape that name a program installed on the machine, as dotted paths:
 * a name where there is one and null where there is not. Any other type stays red.
 */
export function maskInstalled(shape: unknown, paths: string[]): unknown {
  for (const path of paths) {
    const keys = path.split(".");
    const last = keys.pop()!;
    const parent = keys.reduce<any>((node, key) => node?.[key], shape);
    if (parent?.[last] === "string" || parent?.[last] === "null") parent[last] = "<name or null>";
  }
  return shape;
}

/** For a list whose order the server takes from the filesystem. */
export function sortLists(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortLists).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sortLists(item)]));
  return value;
}

/** The headers a client, or its safety, relies on. */
const HEADERS = [
  "content-type", "cache-control", "content-encoding", "content-disposition", "vary", "location",
  "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy",
  "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers",
  "access-control-allow-credentials", "access-control-expose-headers", "access-control-max-age",
];

/** Those of them an answer carries, cookies included: every attribute, without the secret. */
export function headersOf(res: Response): Record<string, string> {
  const headers = Object.fromEntries(HEADERS.flatMap((name) => (res.headers.has(name) ? [[name, res.headers.get(name)!]] : [])));
  const cookies = res.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies.map((cookie) => cookie.replace(/^([^=;]+=)[^;]+/, "$1<secret>")).join("\n");
  if (res.headers.has("etag")) headers.etag = "present";
  return headers;
}
