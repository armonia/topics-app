/** Ask a case, make the answer comparable, and compare it with a recorded file. */
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Case } from "./cases";
import { headersOf, normalize, normalizeString, shapeOf, sortLists } from "./normalize";
import type { Target } from "./target";

export function golden(file: string, target: () => Target, extraScratch: () => string[] = () => []) {
  const path = join(import.meta.dir, file);
  const record = process.env.TOPICS_CONTRACT_RECORD === "1";
  if (record && process.env.TOPICS_CONTRACT_SERVER_CMD) throw new Error("the golden is recorded against Bun: unset TOPICS_CONTRACT_SERVER_CMD");
  const expected: Record<string, unknown> = !record && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const recorded: Record<string, unknown> = {};

  async function answer(c: Case): Promise<unknown> {
    const { base, home, dataDir } = target();
    const abort = new AbortController();
    const res = await fetch(base + c.path, {
      method: c.method,
      headers: { ...(c.body === undefined ? {} : { "content-type": "application/json" }), ...c.headers },
      body: c.form ? c.form() : c.body === undefined ? undefined : typeof c.body === "string" ? c.body : JSON.stringify(c.body),
      redirect: "manual",
      signal: abort.signal,
    });
    const headers = headersOf(res);
    const type = headers["content-type"] ?? "";
    const scratch = [...extraScratch(), home, dataDir, join(home, "..")];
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

  function check(name: string, got: unknown): void {
    if (record) {
      recorded[name] = got;
      return;
    }
    expect(expected[name], `no golden for "${name}": record it against Bun`).toBeDefined();
    expect(got).toEqual(expected[name] as object);
  }

  function save(): void {
    if (record) writeFileSync(path, `${JSON.stringify(recorded, null, 1)}\n`);
  }

  return { answer, check, save };
}
