import { createHash } from "node:crypto";

const sorted = (value: unknown): unknown => (Array.isArray(value) ? value.map(sorted)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]))
    : value);
/** A long answer as a case keeps it: the same for two values `toEqual` holds equal as JSON. */
export const digest = (value: unknown): string =>
  createHash("sha1").update(JSON.stringify(sorted(JSON.parse(JSON.stringify(value ?? null))))).digest("hex").slice(0, 10);
