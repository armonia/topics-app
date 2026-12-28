/**
 * What every HTTP contract file shares: asks the server, normalizes the answer
 * and compares it with a golden file (or records it).
 */
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "./target";
import type { Case } from "./cases";
import { withoutAdditions, withoutRustOnly } from "./additions";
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
    try {
      c.keep?.(parsed);
    } catch (error) {
      // An answer without what the later cases need: say what came instead of it.
      throw new Error(`${c.method} ${c.path} answered ${res.status} ${JSON.stringify(parsed).slice(0, 1_000)}`, { cause: error });
    }
    body = c.match === "value" ? normalize(c.unordered ? sortLists(parsed) : parsed, scratch) : c.match === "shape" ? shapeOf(parsed) : Object.keys(parsed).sort();
  } else {
    const text = await res.text();
    body = c.match === "value" ? normalizeString(text, scratch) : text ? "<text>" : "";
  }
  // Which route this answers, for the coverage column of the map.
  const request = `${c.method} ${normalizeString(decodeURIComponent(c.path.split("?")[0]!), scratch)}`;
  return { request, status: res.status, headers, body };
}

/** Opens a `/bin/sh` through the PTY bridge and returns its id. A refusal is told with its status and body. */
export async function openShell(target: Target): Promise<string> {
  const res = await fetch(`${target.base}/api/terminal/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: target.home, cols: 80, rows: 24 }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST /api/terminal/sessions answered ${res.status} ${text.slice(0, 1_000)}`);
  const body = JSON.parse(text) as { id?: string; session?: { id: string } };
  return body.id ?? body.session!.id;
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
      expect(strict ? withoutRustOnly(got, golden[name]) : withoutAdditions(got, golden[name], match, added)).toEqual(golden[name] as object);
      if (added.length) console.log(`[contract] ${name}: fields the golden does not have yet: ${added.join(", ")}`);
    },
    save(): void {
      if (record) writeFileSync(file, `${JSON.stringify(recorded, null, 1)}\n`);
    },
  };
}
