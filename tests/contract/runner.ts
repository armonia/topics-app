/**
 * What every HTTP contract file shares: asks the server, normalizes the answer
 * and compares it with a golden file (or records it).
 */
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "./target";
import type { Case } from "./cases";
import { withoutAdditions } from "./additions";
import { headersOf, normalize, normalizeString, shapeOf, sortLists } from "./normalize";

export const record = process.env.TOPICS_CONTRACT_RECORD === "1";
if (record && process.env.TOPICS_CONTRACT_SERVER_CMD) throw new Error("the golden is recorded against Bun: unset TOPICS_CONTRACT_SERVER_CMD");

/** A port must give exactly the recorded answer; Bun may answer with more fields (see additions.ts). */
const strict = !!process.env.TOPICS_CONTRACT_SERVER_CMD || process.env.TOPICS_CONTRACT_STRICT === "1";

export async function answer(target: Target, repo: string, c: Case): Promise<unknown> {
  const abort = new AbortController();
  const res = await fetch(target.base + c.path, {
    method: c.method,
    headers: { ...(c.body === undefined ? {} : { "content-type": "application/json" }), ...c.headers },
    body: c.form ? c.form() : c.body === undefined ? undefined : typeof c.body === "string" ? c.body : JSON.stringify(c.body),
    redirect: "manual",
    signal: abort.signal,
  });
  const headers = headersOf(res);
  const type = headers["content-type"] ?? "";
  const scratch = [repo, target.home, target.dataDir, join(target.home, "..")];
  let body: unknown;
  if (type.includes("text/event-stream")) {
    abort.abort();
    body = "<stream>";
  } else if (type.includes("json")) {
    const parsed = await res.json();
    c.keep?.(parsed);
    body = c.match === "value" ? normalize(c.unordered ? sortLists(parsed) : parsed, scratch) : c.match === "shape" ? shapeOf(parsed) : Object.keys(parsed).sort();
  } else {
    const text = await res.text();
    body = c.match === "value" ? normalizeString(text, scratch) : text ? "<text>" : "";
  }
  // Which route this answers, for the coverage column of the map.
  const request = `${c.method} ${normalizeString(decodeURIComponent(c.path.split("?")[0]!), scratch)}`;
  return { request, status: res.status, headers, body };
}

/** The recorded answers of one file. A golden taken from the server being judged judges nothing: `record` is for Bun only. */
export function openGolden(file: string) {
  const golden: Record<string, unknown> = !record && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const recorded: Record<string, unknown> = {};
  return {
    check(name: string, got: unknown, match: Case["match"]): void {
      if (record) {
        recorded[name] = got;
        return;
      }
      expect(golden[name], `no golden for "${name}": record it against Bun`).toBeDefined();
      const added: string[] = [];
      expect(strict ? got : withoutAdditions(got, golden[name], match, added)).toEqual(golden[name] as object);
      if (added.length) console.log(`[contract] ${name}: fields the golden does not have yet: ${added.join(", ")}`);
    },
    save(): void {
      if (record) writeFileSync(file, `${JSON.stringify(recorded, null, 1)}\n`);
    },
  };
}
