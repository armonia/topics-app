/**
 * Shared-budget gates must judge the growth a PR brings, not the debt main
 * already carries (card 9b8eaf81: 4 of 25 merge-queue reds in the 20/12
 * velocity study were check:bundle / check:bloat falling on PRs that did not
 * touch the file).
 *
 * Each case plays TWO PRs in sequence against a throwaway git repo. The first
 * grows the shared budget and merges; the second touches only something
 * unrelated and must come out green. A control PR that really grows past the
 * margin must stay red. The scripts run as processes: the exit code is
 * what stops the queue.
 *
 * @covers GATE-BUNDLE-FRESH-01
 * @covers GATE-02
 */
import { describe, test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join, resolve, dirname } from "path";
import { gzipSync } from "zlib";
import { readFileSync } from "fs";
import { gitEnv } from "../tests/setup/bun-test-preload";

const BUNDLE = resolve(import.meta.dir, "check-bundle-size.ts");
const BLOAT = resolve(import.meta.dir, "check-bloat.ts");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf-8", env: gitEnv() });
  expect(r.status).toBe(0);
  return r.stdout;
}
function put(dir: string, path: string, body: string | Buffer): void {
  const abs = join(dir, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
}
function newRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "shared-budget-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  return dir;
}
function commit(dir: string, msg: string): void {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
}
/** Open a PR branch from the current main. */
function branch(dir: string, name: string): void {
  git(dir, "checkout", "-q", "-b", name, "main");
}
/** Merge a PR branch into main (fast-forward, like the queue) and go back to main. */
function merge(dir: string, name: string): void {
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--ff-only", name);
}

// ---------------------------------------------------------------- bundle

/** Incompressible bytes, so gz tracks raw and one number drives both budgets. */
function noise(n: number): Buffer {
  const b = Buffer.alloc(n);
  let x = 12345;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    b[i] = x >> 16;
  }
  return b;
}
function writeBundle(dir: string, bytes: number): void {
  rmSync(join(dir, "public"), { recursive: true, force: true });
  put(dir, "public/index.html", `<script type="module" src="/assets/index-abc.js"></script>`);
  put(dir, "public/assets/index-abc.js", noise(bytes));
  const t = Date.now() / 1000 + 60; // built AFTER the sources: passes the freshness check
  utimesSync(join(dir, "public/assets/index-abc.js"), t, t);
  utimesSync(join(dir, "public/index.html"), t, t);
}
function bundleBaseline(bytes: number): string {
  const gz = gzipSync(noise(bytes), { level: 9 }).byteLength;
  return JSON.stringify({
    tolerance_pct: 2,
    entry_eager: { raw: bytes, gz },
    critical_path: { raw: bytes, gz, files: 1 },
    total_assets: { raw: bytes },
  });
}
/** `baseRef` as an argument, or `viaEnv` as CI sets it in a merge group (BUNDLE_BASE_REF). */
function runBundle(dir: string, baseRef = "main", viaEnv = false): { code: number; out: string } {
  const r = spawnSync("bun", viaEnv ? ["run", BUNDLE] : ["run", BUNDLE, `--base-ref=${baseRef}`], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...process.env, BUNDLE_BASE_REF: viaEnv ? baseRef : "" },
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe("check:bundle on two PRs in sequence", () => {
  const BASE = 100_000;
  function mainAtCeiling(): string {
    const dir = newRepo();
    put(dir, "client/src/app.ts", "export const a = 1;\n");
    put(dir, "server/api.ts", "export const s = 1;\n");
    put(dir, "scripts/bundle-baseline.json", bundleBaseline(BASE));
    commit(dir, "main");
    // PR 1 grows the entry by 1.9%, inside the 2% margin, and merges. The baseline is not touched.
    branch(dir, "pr1");
    put(dir, "client/src/app.ts", "export const a = 2;\n");
    commit(dir, "pr1");
    merge(dir, "pr1");
    return dir;
  }

  test("PR 1 alone, inside the margin, is green", () => {
    const dir = newRepo();
    put(dir, "client/src/app.ts", "export const a = 1;\n");
    put(dir, "scripts/bundle-baseline.json", bundleBaseline(BASE));
    commit(dir, "main");
    branch(dir, "pr1");
    put(dir, "client/src/app.ts", "export const a = 2;\n");
    commit(dir, "pr1");
    writeBundle(dir, Math.round(BASE * 1.019));
    expect(runBundle(dir).code).toBe(0);
  });

  test("PR 2, server/ only, inherits +2.1% and still exits 0", () => {
    const dir = mainAtCeiling();
    branch(dir, "pr2");
    put(dir, "server/api.ts", "export const s = 2;\n");
    commit(dir, "pr2");
    // 1.9% from PR 1 plus a 37-byte-style drift: over the 2% ceiling, none of it PR 2's.
    writeBundle(dir, Math.round(BASE * 1.021));
    const { code, out } = runBundle(dir);
    expect(out).toContain("not judged");
    expect(code).toBe(0);
  });

  test("a PR that really grows the bundle past the margin stays red", () => {
    const dir = mainAtCeiling();
    branch(dir, "pr3");
    put(dir, "client/src/app.ts", "export const a = 3;\n");
    commit(dir, "pr3");
    writeBundle(dir, Math.round(BASE * 1.05));
    const { code, out } = runBundle(dir);
    expect(code).toBe(1);
    expect(out).toContain("Bundle budget exceeded");
  });

  test("on main itself (HEAD is the base) the full ratchet keeps running", () => {
    const dir = mainAtCeiling();
    writeBundle(dir, Math.round(BASE * 1.05));
    expect(runBundle(dir).code).toBe(1);
  });
});

/**
 * The merge queue: PR 1 (client) sits in group 1 and is NOT on main yet; PR 2
 * (server only) is in group 2, built on group 1. main is still the commit
 * before PR 1, so a diff against main carries PR 1's client files.
 */
describe("check:bundle in a merge group behind a client PR", () => {
  function groups(): { dir: string; base: string } {
    const dir = newRepo();
    put(dir, "client/src/app.ts", "export const a = 1;\n");
    put(dir, "server/api.ts", "export const s = 1;\n");
    put(dir, "scripts/bundle-baseline.json", bundleBaseline(BASE_GROUP));
    commit(dir, "main");
    git(dir, "checkout", "-q", "-b", "group1", "main");
    put(dir, "client/src/app.ts", "export const a = 2;\n");
    commit(dir, "pr1");
    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "checkout", "-q", "-b", "group2");
    put(dir, "server/api.ts", "export const s = 2;\n");
    commit(dir, "pr2");
    writeBundle(dir, Math.round(BASE_GROUP * 1.021)); // PR 1's growth, none of it PR 2's
    return { dir, base };
  }
  const BASE_GROUP = 100_000;

  test("measured against main (the old behaviour) it is red", () => {
    const { dir } = groups();
    expect(runBundle(dir, "main").code).toBe(1);
  });

  test("measured against the group base (merge_group.base_sha) it is green", () => {
    const { dir, base } = groups();
    const { code, out } = runBundle(dir, base, true);
    expect(out).toContain("not judged");
    expect(code).toBe(0);
  });

  test("a group whose own PR grows the bundle past the margin stays red", () => {
    const { dir, base } = groups();
    put(dir, "client/src/app.ts", "export const a = 3;\n");
    commit(dir, "pr2 grows client");
    writeBundle(dir, Math.round(BASE_GROUP * 1.05));
    expect(runBundle(dir, base, true).code).toBe(1);
  });
});

// ----------------------------------------------------------------- bloat

const lines = (n: number, salt: string) =>
  `${Array.from({ length: n }, (_, i) => `export const ${salt}${i} = ${i} + ${i} * 2;`).join("\n")}\n`;

const BLOAT_BASELINE = JSON.stringify({
  $schema: "bloat-baseline-v1",
  _comment: [],
  updated: "2026-12-20",
  tolerance_pct: 5,
  max_lines: 100,
  min_clone_lines: 20,
  files: { "client/src/lib/i18n-en.ts": 300 },
  duplicated_lines: 0,
  clone_groups: 0,
});
function runBloat(dir: string, baseRef = "main", viaEnv = false): { code: number; out: string } {
  const r = spawnSync("bun", viaEnv ? ["run", BLOAT, `--root=${dir}`] : ["run", BLOAT, `--root=${dir}`, `--base-ref=${baseRef}`], {
    encoding: "utf-8",
    env: { ...process.env, BLOAT_BASE_REF: viaEnv ? baseRef : "" },
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe("check:bloat on two PRs in sequence (i18n-en.ts)", () => {
  function mainPastCeiling(): string {
    const dir = newRepo();
    put(dir, "client/src/lib/i18n-en.ts", lines(300, "k"));
    put(dir, "server/other.ts", "export const o = 1;\n");
    put(dir, "scripts/bloat-baseline.json", BLOAT_BASELINE);
    commit(dir, "main");
    // PR 1: +100 lines (ceiling is 300 + 120) and merges. Then a second merge adds 30:
    // each fit its own margin, together they sit at 430 against a recorded 300.
    branch(dir, "pr1");
    put(dir, "client/src/lib/i18n-en.ts", lines(400, "k"));
    commit(dir, "pr1");
    merge(dir, "pr1");
    branch(dir, "pr1b");
    put(dir, "client/src/lib/i18n-en.ts", lines(430, "k"));
    commit(dir, "pr1b");
    merge(dir, "pr1b");
    return dir;
  }

  test("PR 2 that never touches i18n-en.ts is green although main is past the ceiling", () => {
    const dir = mainPastCeiling();
    branch(dir, "pr2");
    put(dir, "server/other.ts", "export const o = 2;\n");
    commit(dir, "pr2");
    const { code, out } = runBloat(dir);
    expect(out).not.toContain("GREW");
    expect(code).toBe(0);
  });

  test("a PR that adds a few lines to it, past the ceiling, is red", () => {
    const dir = mainPastCeiling();
    branch(dir, "pr2");
    put(dir, "client/src/lib/i18n-en.ts", lines(450, "k"));
    commit(dir, "pr2");
    const { code, out } = runBloat(dir);
    expect(code).toBe(1);
    expect(out).toContain("GREW");
  });

  test("a PR that shortens it, still past the ceiling, is green", () => {
    const dir = mainPastCeiling();
    branch(dir, "pr2");
    put(dir, "client/src/lib/i18n-en.ts", lines(425, "k"));
    commit(dir, "pr2");
    expect(runBloat(dir).code).toBe(0);
  });

  test("a PR that really grows it past the margin stays red", () => {
    const dir = mainPastCeiling();
    branch(dir, "pr3");
    put(dir, "client/src/lib/i18n-en.ts", lines(600, "k"));
    commit(dir, "pr3");
    const { code, out } = runBloat(dir);
    expect(code).toBe(1);
    expect(out).toContain("GREW");
  });

  test("on main itself (HEAD is the base) the full ratchet keeps running", () => {
    const dir = mainPastCeiling();
    const { code, out } = runBloat(dir);
    expect(code).toBe(1);
    expect(out).toContain("GREW");
  });
});

describe("check:bloat in a merge group behind an i18n-en.ts PR", () => {
  function groups(): { dir: string; base: string } {
    const dir = newRepo();
    put(dir, "client/src/lib/i18n-en.ts", lines(300, "k"));
    put(dir, "server/other.ts", "export const o = 1;\n");
    put(dir, "scripts/bloat-baseline.json", BLOAT_BASELINE);
    commit(dir, "main");
    // Group 1 holds a PR that grew i18n-en.ts to the ceiling; it is not on main yet.
    git(dir, "checkout", "-q", "-b", "group1", "main");
    put(dir, "client/src/lib/i18n-en.ts", lines(415, "k"));
    commit(dir, "pr1");
    put(dir, "client/src/lib/i18n-en.ts", lines(425, "k"));
    commit(dir, "pr1 follow-up on the same group");
    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "checkout", "-q", "-b", "group2");
    return { dir, base };
  }

  test("a server-only PR behind it is red against main (the old behaviour)", () => {
    const { dir } = groups();
    put(dir, "server/other.ts", "export const o = 2;\n");
    commit(dir, "pr2");
    const { code, out } = runBloat(dir, "main");
    expect(out).toContain("GREW");
    expect(code).toBe(1);
  });

  test("the same PR is green against the group base (merge_group.base_sha)", () => {
    const { dir, base } = groups();
    put(dir, "server/other.ts", "export const o = 2;\n");
    commit(dir, "pr2");
    const { code, out } = runBloat(dir, base, true);
    expect(out).not.toContain("GREW");
    expect(code).toBe(0);
  });

  test("two PRs each under the ceiling: the second is judged on the group ahead, and is red if the sum passes it", () => {
    const dir = newRepo();
    put(dir, "client/src/lib/i18n-en.ts", lines(400, "k"));
    put(dir, "scripts/bloat-baseline.json", BLOAT_BASELINE);
    commit(dir, "main");
    git(dir, "checkout", "-q", "-b", "group1", "main");
    put(dir, "client/src/lib/i18n-en.ts", lines(415, "k"));
    commit(dir, "pr1 adds 15");
    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "checkout", "-q", "-b", "group2");
    put(dir, "client/src/lib/i18n-en.ts", lines(420, "k"));
    commit(dir, "pr2 fits on top");
    expect(runBloat(dir, base, true).code).toBe(0);
    put(dir, "client/src/lib/i18n-en.ts", lines(430, "k"));
    commit(dir, "pr2 passes the ceiling on top");
    expect(runBloat(dir, base, true).code).toBe(1);
  });

  test("a PR in the group that really grows it past the margin stays red", () => {
    const { dir, base } = groups();
    put(dir, "client/src/lib/i18n-en.ts", lines(600, "k"));
    commit(dir, "pr2 grows i18n");
    const { code, out } = runBloat(dir, base, true);
    expect(code).toBe(1);
    expect(out).toContain("GREW");
  });
});

/**
 * The wiring in ci.yml: the cases above prove the scripts honour BLOAT_BASE_REF / BUNDLE_BASE_REF, but in the queue
 * only the workflow sets them. Without this, dropping the step leaves every case green and the queue back on main.
 */
describe("ci.yml gives the merge group base to the shared budgets", () => {
  const text = readFileSync(resolve(import.meta.dir, "../.github/workflows/ci.yml"), "utf-8");
  type Step = { name?: string; if?: string; run?: string; env?: Record<string, string> };
  const gates = (Bun as unknown as { YAML: { parse(t: string): { jobs: { gates: { steps: Step[] } } } } }).YAML.parse(text).jobs.gates.steps;
  const at = (prefix: string) => gates.findIndex((s) => s.name?.startsWith(prefix));
  const wiring = at("Judge the shared budgets against the merge group base");
  const guard = at("Static guard rails");
  const bundle = at("Bundle size budget");

  test("a step before bloat and bundle fetches the group base and exports both variables", () => {
    expect(wiring).toBeGreaterThanOrEqual(0);
    expect(wiring).toBeLessThan(guard);
    expect(guard).toBeLessThan(bundle);
    const step = gates[wiring]!;
    expect(step.env?.GROUP_BASE_SHA).toContain("github.event.merge_group.base_sha");
    expect(step.env?.GROUP_BASE_SHA).toContain("merge_group");
    expect(step.run).toContain('git fetch --no-tags --depth=2 origin "$GROUP_BASE_SHA"');
    expect(step.run).toContain('BLOAT_BASE_REF=$GROUP_BASE_SHA" >> "$GITHUB_ENV"');
    expect(step.run).toContain('BUNDLE_BASE_REF=$GROUP_BASE_SHA" >> "$GITHUB_ENV"');
  });

  test("the two guards do not override the variables, and bundle still runs on the queue", () => {
    for (const i of [guard, bundle]) expect(JSON.stringify(gates[i]!.env ?? {})).not.toMatch(/BASE_REF/);
    expect(gates[bundle]!.if).toContain("event_name != 'pull_request'");
    expect(gates[bundle]!.run).toBe("bun run check:bundle");
  });
});
