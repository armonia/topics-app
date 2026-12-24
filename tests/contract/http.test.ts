/**
 * HTTP contract: scenario cases, then every exact GET route of the map, compared
 * with `golden.json`.
 *
 * `TOPICS_CONTRACT_RECORD=1 bun run test:contract` rewrites the golden. It is recorded
 * against Bun only: a golden taken from the server being judged judges nothing.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, REPO, type Target } from "./target";
import { scenarios, writeFixtureRepo, SWEEP_SKIPPED, SWEEP_KEYS_ONLY, SWEEP_INSTALLED, type Case } from "./cases";
import { headersOf, normalize, normalizeString, shapeOf, sortLists, maskInstalled } from "./normalize";

const GOLDEN = join(import.meta.dir, "golden.json");
const record = process.env.TOPICS_CONTRACT_RECORD === "1";
if (record && process.env.TOPICS_CONTRACT_SERVER_CMD) throw new Error("the golden is recorded against Bun: unset TOPICS_CONTRACT_SERVER_CMD");
const golden: Record<string, unknown> = !record && existsSync(GOLDEN) ? JSON.parse(readFileSync(GOLDEN, "utf8")) : {};
const recorded: Record<string, unknown> = {};

const sweep: string[] = (() => {
  const map = JSON.parse(readFileSync(join(REPO, "openspec/changes/server-on-rust/map.json"), "utf8")) as {
    routes: Array<{ kind: string; path: string; methods: string[] | null }>;
  };
  return [...new Set(map.routes.filter((r) => r.kind === "exact" && r.methods?.includes("GET")).map((r) => r.path))]
    .filter((path) => !SWEEP_SKIPPED[path]).sort();
})();

let target: Target;
let repo: string;

async function answer(c: Case): Promise<unknown> {
  const abort = new AbortController();
  const res = await fetch(target.base + c.path, {
    method: c.method,
    headers: { ...(c.body === undefined ? {} : { "content-type": "application/json" }), ...c.headers },
    body: c.body === undefined ? undefined : typeof c.body === "string" ? c.body : JSON.stringify(c.body),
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

function check(name: string, got: unknown): void {
  if (record) {
    recorded[name] = got;
    return;
  }
  expect(golden[name], `no golden for "${name}": record it against Bun`).toBeDefined();
  expect(got).toEqual(golden[name] as object);
}

beforeAll(async () => {
  target = await startTarget();
  repo = writeFixtureRepo(target);
}, 120_000);

afterAll(async () => {
  await target?.stop();
  if (record) writeFileSync(GOLDEN, `${JSON.stringify(recorded, null, 1)}\n`);
}, 60_000);

describe("scenarios", () => {
  // The names are fixed, the ids are of this run: the list is built once the server is up.
  const names = scenarios({ home: "/unused" } as Target, "/unused").map((c) => c.name);
  let cases: Case[];
  for (const [i, name] of names.entries()) {
    test(name, async () => {
      cases ??= scenarios(target, repo);
      const c = cases[i]!;
      const got = await answer(c);
      check(`${c.method} ${name}`, got);
    }, 30_000);
  }
});

describe("every exact GET route, without parameters", () => {
  for (const path of sweep) {
    test(path, async () => {
      const got = await answer({ name: path, method: "GET", path, match: SWEEP_KEYS_ONLY.has(path) ? "keys" : "shape" });
      maskInstalled((got as { body: unknown }).body, SWEEP_INSTALLED[path] ?? []);
      check(`sweep GET ${path}`, got);
    }, 30_000);
  }
});

// The figures of each subsystem follow what the machine is doing: what a client draws does not.
test("health names every subsystem, with a state and a reason", async () => {
  const { subsystems } = (await (await fetch(`${target.base}/api/system/health`)).json()) as { subsystems: Array<{ id: string; state: string; reason: string }> };
  expect(subsystems.map((s) => s.id).sort()).toEqual(["ai-bridge", "browser-engines", "claude-cli", "database", "pty-bridge", "relay", "server", "watcher"]);
  for (const s of subsystems) {
    expect(["ok", "warn", "error", "off"]).toContain(s.state);
    expect(s.reason).toBeString();
  }
}, 30_000);
