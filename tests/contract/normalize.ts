/** What makes two answers of two servers comparable: identifiers, clocks and scratch paths are replaced. */

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HEX = /\b[0-9a-f]{7,64}\b/g;
const ISO = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g;

export function normalizeString(value: string, scratch: string[]): string {
  let out = value;
  for (const path of scratch) out = out.split(path).join("<scratch>");
  // A session key is `topic:` plus eight hex digits, which can all be figures: matched by its form, not by its letters.
  return out.replace(UUID, "<uuid>").replace(/\btopic:[0-9a-f]{8}\b/g, "topic:<id>").replace(ISO, "<time>").replace(HEX, (run) => (/\d/.test(run) && /[a-f]/.test(run) ? "<hex>" : run));
}

/** Fields that name one run of one server: its boot, its clocks. */
function perRun(key: string, item: unknown): string | null {
  if (key === "boot" && typeof item === "string") return "<boot>";
  return /(Ms|_ms|mtime|At|_at|etag|rev)$/.test(key) && typeof item === "number" ? "<ms>" : null;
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
  if (Array.isArray(value)) return value.length ? [value.map(shapeOf).reduce(merge)] : [];
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [normalizeString(key, []), shapeOf(item)]));
  }
  return typeof value;
}

function merge(a: unknown, b: unknown): unknown {
  if (JSON.stringify(a) === JSON.stringify(b)) return a;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    return Object.fromEntries(keys.map((key) => {
      const [x, y] = [(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]];
      return [key, x === undefined ? y : y === undefined ? x : merge(x, y)];
    }));
  }
  return [...new Set([a, b].map((x) => JSON.stringify(x)))].sort().join(" | ");
}
