/** The recorded answers of `parity.test.ts` (`../parity.cases.json`), shared by its modules. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { recordedCases } from "../../recorded";

/** Folders born at run time: a test names them here. */
export const roots: Record<string, string> = {};
export const cases = recordedCases(join(import.meta.dir, "../parity.test.ts"), roots);

/** One digest per value, whatever the order of its keys: for long answers asked many times. */
export function digest(value: unknown): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
  return createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");
}
