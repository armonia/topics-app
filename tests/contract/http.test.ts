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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, rustFrontSwitchedOn, REPO, type Target } from "./target";
import { scenarios, writeFixtureRepo, SWEEP_SKIPPED, SWEEP_KEYS_ONLY, SWEEP_INSTALLED, type Case } from "./cases";
import { maskInstalled } from "./normalize";
import { answer, openGolden } from "./runner";

const golden = openGolden(join(import.meta.dir, "golden.json"));
const check = golden.check;

const sweep: string[] = (() => {
  const map = JSON.parse(readFileSync(join(REPO, "openspec/changes/server-on-rust/map.json"), "utf8")) as {
    routes: Array<{ kind: string; path: string; methods: string[] | null }>;
  };
  return [...new Set(map.routes.filter((r) => r.kind === "exact" && r.methods?.includes("GET")).map((r) => r.path))]
    .filter((path) => !SWEEP_SKIPPED[path]).sort();
})();

let target: Target;
let repo: string;

beforeAll(async () => {
  target = await startTarget();
  repo = writeFixtureRepo(target);
}, 120_000);

afterAll(async () => {
  await target?.stop();
  golden.save();
}, 60_000);

describe("scenarios", () => {
  // The names are fixed, the ids are of this run: the list is built once the server is up.
  const names = scenarios({ home: "/unused" } as Target, "/unused").map((c) => c.name);
  let cases: Case[];
  for (const [i, name] of names.entries()) {
    test(name, async () => {
      cases ??= scenarios(target, repo);
      const c = cases[i]!;
      const got = await answer(target, repo, c);
      check(`${c.method} ${name}`, got, c.match);
    }, 30_000);
  }
});

describe("every exact GET route, without parameters", () => {
  for (const path of sweep) {
    test(path, async () => {
      const match = SWEEP_KEYS_ONLY.has(path) ? "keys" : "shape";
      const got = await answer(target, repo, { name: path, method: "GET", path, match });
      maskInstalled((got as { body: unknown }).body, SWEEP_INSTALLED[path] ?? []);
      check(`sweep GET ${path}`, got, match);
    }, 30_000);
  }
});

// The figures of each subsystem follow what the machine is doing: what a client draws does not.
test("health names every subsystem, with a state and a reason", async () => {
  const { subsystems } = (await (await fetch(`${target.base}/api/system/health`)).json()) as { subsystems: Array<{ id: string; state: string; reason: string }> };
  const names = ["ai-bridge", "browser-engines", "claude-cli", "database", "pty-bridge", "relay", "server", "watcher"];
  if (rustFrontSwitchedOn) names.push("rust-front");
  expect(subsystems.map((s) => s.id).sort()).toEqual(names.sort());
  if (rustFrontSwitchedOn) expect(subsystems.find((s) => s.id === "rust-front")?.state).toBe("ok");
  for (const s of subsystems) {
    expect(["ok", "warn", "error", "off"]).toContain(s.state);
    expect(s.reason).toBeString();
  }
}, 30_000);
