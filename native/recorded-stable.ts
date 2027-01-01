/**
 * An answer of a running server without what belongs to one run, so that it can
 * be recorded and compared later (`recorded.ts`): the folders of the run by name,
 * ids by order of first appearance, instants by their distance from the instant
 * the fixtures were written at.
 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const INSTANT = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?/g;
const MILLIS = /\b1\d{12}\b/g;
const MONTH = 31 * 86_400_000;

export function stableAnswers(since: number, roots: () => Record<string, string>) {
  const ids = new Map<string, string>();
  const id = (found: string) => ids.get(found) ?? (ids.set(found, `<id${ids.size}>`), ids.get(found)!);
  /** What the server read from its own clock is one word; what a fixture wrote keeps its distance. */
  const at = (ms: number, raw: string) => {
    if (Math.abs(ms - since) > MONTH) return raw;
    return ms > since ? "<now>" : `<since${ms - since}>`;
  };
  const text = (value: string): string => {
    let out = value;
    for (const [name, folder] of Object.entries(roots()).sort((a, b) => b[1].length - a[1].length)) out = out.replaceAll(folder, `<${name}>`);
    return out
      .replace(UUID, id)
      .replace(INSTANT, (t) => at(Date.parse(`${t.replace(" ", "T").replace(/Z$/, "")}Z`), t))
      .replace(MILLIS, (n) => at(Number(n), n));
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (typeof value === "number") return value > 1e12 && Math.abs(value - since) <= MONTH ? at(value, String(value)) : value;
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), walk(v)]));
    return value;
  };
  return walk;
}
