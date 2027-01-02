/**
 * the compiled crates of the `tauri` job are written on main and only read in the queue.
 *
 * WHY. The job runs in the merge queue and never on main, and GitHub lets a merge group read its own entries and
 * main's. It saved 900 MB per group that no other group could read, and compiled from zero every time: 22-37 minutes
 * on the Mac, the last job to end in 6 groups of 10 (30/12/2026). The two sides meet only on an equal key, so what
 * goes into it (shared-key, workspaces, runner) is compared here: a difference is not a red anywhere, only a slow queue.
 *
 * @covers GATE-45
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { CAP, type Entry, family, MAIN, plan } from "../../scripts/ci-cache-prune";

type Step = { id?: string; uses?: string; if?: string; with?: Record<string, string>; run?: string };
type Job = { "runs-on"?: string; steps?: Step[]; strategy?: { matrix?: { os?: string[] | string } } };
type Doc = { on?: { push?: { branches?: string[] } }; jobs?: Record<string, Job> };
const parse = (t: string) => (Bun as unknown as { YAML: { parse(t: string): Doc } }).YAML.parse(t);
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const CI = read(".github/workflows/ci.yml");
const WARM = read(".github/workflows/ci-cache-warm.yml");

function gaps(ciText: string, warmText: string): string[] {
  const out: string[] = [];
  const warmDoc = parse(warmText);
  const ci = parse(ciText).jobs?.tauri;
  const warm = warmDoc.jobs?.tauri;
  const cache = (j?: Job) => j?.steps?.find((s) => s.uses?.startsWith("Swatinem/rust-cache@"));
  const [reader, writer] = [cache(ci), cache(warm)];
  if (!reader || !writer) return ["one of the two jobs has no Rust cache"];
  if (JSON.stringify(warmDoc.on?.push?.branches) !== '["main"]') out.push("the writer does not run on main");
  if (String(reader.with?.["save-if"]) !== "false") out.push("the queue saves an entry nobody else can read");
  if (writer.with?.["save-if"] !== undefined) out.push("the writer may not save");
  if (!reader.with?.["shared-key"]) out.push("no shared-key: the job name goes into the key");
  for (const k of ["shared-key", "workspaces", "key", "prefix-key", "env-vars", "cache-directories"]) {
    if (reader.with?.[k] !== writer.with?.[k]) out.push(`${k} differs between the queue and main`);
  }
  if (!ci?.["runs-on"]?.includes("matrix.os == 'macos-latest' && 'macos-26-intel'")) out.push("the Mac of the queue changed");
  if (!warm?.["runs-on"]?.includes("matrix.os == 'macos-latest' && 'macos-26-intel'")) out.push("the Mac of the writer is another one");
  if (!warm?.strategy?.matrix?.os?.includes("macos-latest")) out.push("the writer skips the Mac");
  // What the queue compiles, the writer compiles.
  const ran = (j?: Job) => (j?.steps ?? []).map((s) => s.run ?? "").join("\n");
  for (const c of ["scripts/build-native-addon.sh", "native/disk/Cargo.toml", "cargo check", "cargo test --lib", "cargo build --release"]) {
    if (!ran(ci).includes(c)) out.push(`the queue no longer runs ${c}`);
    if (!ran(warm).includes(c)) out.push(`the writer does not build ${c}`);
  }
  return out;
}

describe("the crates of the tauri job are written on main and read in the queue", () => {
  it("the two jobs meet on the same key", () => expect(gaps(CI, WARM)).toEqual([]));

  const mutations: Array<[string, () => [string, string], string]> = [
    ["the queue saves again", () => [CI.replace('save-if: "false"', 'save-if: "true"'), WARM], "the queue saves"],
    ["the queue uses another shared-key", () => [CI.replace("shared-key: tauri-${{ matrix.os }}", "shared-key: shell"), WARM], "shared-key differs"],
    ["the writer misses a workspace", () => [CI, WARM.replace("            native\n", "")], "workspaces differs"],
    ["the writer moves to another Mac", () => [CI, WARM.replace("'macos-26-intel'", "'macos-26'")], "another one"],
    ["the writer stops building the unit tests", () => [CI, WARM.replace("cargo test --lib --no-run", "true")], "cargo test --lib"],
  ];
  for (const [name, make, expected] of mutations) {
    it(`mutation: ${name}, red`, () => {
      const [c, w] = make();
      expect(c !== CI || w !== WARM).toBe(true);
      expect(gaps(c, w).join("; ")).toContain(expected);
    });
  }
});

/**
 * The repository has one 10 GB quota and GitHub evicts the least recently read entry. On 30/12/2026, 27 GB were saved
 * in three hours and the two entries of main were gone 50 minutes after a group had read them.
 */
function quotaGaps(ciText: string, channelsText: string, sidecarText: string, checkText: string): string[] {
  const out: string[] = [];
  const steps = (t: string) => Object.values(parse(t).jobs ?? {}).flatMap((j) => j.steps ?? []);
  // `bun install` takes about 6 s without the entry and 4 s with it: 150 MB per pull request and per group for nothing.
  if (steps(ciText).some((s) => s.uses?.startsWith("actions/cache") && /(^|[\n/])node_modules/.test(String(s.with?.path)))) {
    out.push("ci.yml caches node_modules");
  }
  for (const s of steps(channelsText)) {
    if (s.uses?.startsWith("actions/cache@")) out.push("channels saves on a pull request");
    if (s.uses?.startsWith("actions/cache/save@") && !s.if?.includes("github.event_name != 'pull_request'")) out.push("channels saves on a pull request");
  }
  for (const s of steps(sidecarText)) {
    if (s.uses?.startsWith("Swatinem/rust-cache@") && s.with?.["save-if"] !== "${{ github.event_name == 'push' }}") out.push("sidecar smoke saves on a pull request");
  }
  // The pull request rehearsal of the Mac reads the entry main writes for the queue, and saves none.
  const reader = steps(checkText).find((s) => s.uses?.startsWith("Swatinem/rust-cache@"));
  const writer = parse(WARM).jobs?.tauri?.steps?.find((s) => s.uses?.startsWith("Swatinem/rust-cache@"));
  if (String(reader?.with?.["save-if"]) !== "false") out.push("the Mac check saves on a pull request");
  if (reader?.with?.["shared-key"] !== "tauri-macos-latest" || reader?.with?.workspaces !== writer?.with?.workspaces) {
    out.push("the Mac check does not read main's entry");
  }
  return out;
}

describe("an entry only its own scope can read does not take the quota of main", () => {
  const CHANNELS = read(".github/workflows/channels.yml");
  const SIDECAR = read(".github/workflows/sidecar-smoke.yml");
  const CHECK = read(".github/workflows/tauri-macos-check.yml");
  it("nothing large is saved outside main", () => expect(quotaGaps(CI, CHANNELS, SIDECAR, CHECK)).toEqual([]));

  it("mutation: node_modules cached again, red", () => {
    const m = CI.replace("      - name: Install server deps (root)\n", "      - uses: actions/cache@v4\n        with:\n          path: |\n            node_modules\n          key: x\n      - name: Install server deps (root)\n");
    expect(m).not.toBe(CI);
    expect(quotaGaps(m, CHANNELS, SIDECAR, CHECK)).toContain("ci.yml caches node_modules");
  });

  it("mutation: channels saves on a pull request again, red", () => {
    const m = CHANNELS.replace("github.event_name != 'pull_request' && ", "");
    expect(m).not.toBe(CHANNELS);
    expect(quotaGaps(CI, m, SIDECAR, CHECK)).toContain("channels saves on a pull request");
  });

  it("mutation: sidecar smoke saves on a pull request again, red", () => {
    const m = SIDECAR.replaceAll("save-if: ${{ github.event_name == 'push' }}", "save-if: true");
    expect(m).not.toBe(SIDECAR);
    expect(quotaGaps(CI, CHANNELS, m, CHECK)).toContain("sidecar smoke saves on a pull request");
  });

  it("mutation: the Mac check saves again, red", () => {
    const m = CHECK.replace('save-if: "false"', 'save-if: "true"');
    expect(m).not.toBe(CHECK);
    expect(quotaGaps(CI, CHANNELS, SIDECAR, m)).toContain("the Mac check saves on a pull request");
  });
});

/**
 * the pruner deletes by value before GitHub evicts by last read. The list is the one the runs of 01/01/2027 saved
 * (keys, refs, sizes and times read from their logs), and the refs below were already gone that evening.
 */
describe("the entries are deleted by order of value", () => {
  const SAVED = JSON.parse(read("tests/fixtures/ci-cache-entries.json")) as Entry[];
  const DEAD = new Set(
    SAVED.map((e) => e.ref).filter((r) => r.includes("/gh-readonly-queue/") || r.endsWith("before-3-last") || r.endsWith("final-3-0")),
  );
  const MAC = "v0-rust-tauri-macos-latest-";
  const macOfMain = (list: Entry[]) =>
    list.filter((e) => e.ref === MAIN && e.key.startsWith(MAC)).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]!;
  const ids = (list: Entry[], dead = DEAD) => plan(list, dead).map((d) => d.entry.id);
  const entry = (id: number, key: string, gb: number, ref = MAIN, day = 1): Entry => {
    const at = `2027-01-0${day}T00:00:00Z`;
    return { id, ref, key, size_in_bytes: gb * 1e9, created_at: at, last_accessed_at: at };
  };

  it("keeps the newest Mac and Playwright entries of main on the real list, and drops the older Mac one", () => {
    const doomed = new Set(ids(SAVED));
    expect(doomed.has(macOfMain(SAVED).id)).toBe(false);
    const older = SAVED.filter((e) => e.ref === MAIN && e.key.startsWith(MAC) && e.id !== macOfMain(SAVED).id);
    expect(older.length).toBeGreaterThan(0);
    for (const e of older) expect(doomed.has(e.id)).toBe(true);
    for (const e of plan(SAVED, DEAD).filter((d) => d.tier !== "b")) {
      expect(e.entry.ref === MAIN && e.entry.key.startsWith("playwright-")).toBe(false);
    }
  });

  it("keeps them when they are the least read and everything else is over the cap", () => {
    const list = [
      entry(1, `${MAC}Darwin-x64-7e9a58cf-8800106f`, 0.9),
      entry(2, `playwright-v2-X64-ubuntu24-20261129.29.1-chromium-${"a".repeat(64)}`, 0.6),
      entry(3, "v0-rust-macos-latest-build-Darwin-x64-2259bfeb-2d49c7d0", 12, MAIN, 2),
    ];
    expect(ids(list, new Set())).toEqual([3]);
  });

  it("keeps the entries of the release branch until main has the key or the branch is gone", () => {
    const kept = "refs/heads/topics/rust-port";
    const list = [entry(1, "v0-rust-parity-parity-Linux-x64-15d7adf4-2d49c7d0", 11, kept)];
    expect(ids(list, new Set())).toEqual([]);
    expect(ids(list, new Set([kept]))).toEqual([1]);
    expect(ids([...list, entry(2, list[0]!.key, 1)], new Set())).toEqual([1]);
  });

  it("keeps one copy of a key that carries the commit", () => {
    const key = (sha: string) => `server-arm64-lines-202612224fe8-${"b".repeat(64)}-${sha.repeat(40)}`;
    expect(family(key("c"))).toBe("server-arm64-lines");
    expect(ids([entry(1, key("c"), 1), entry(2, key("d"), 1, MAIN, 2)], new Set())).toEqual([1]);
  });

  it("stops at the limit, channels before smoke", () => {
    const list = [
      entry(1, "v0-rust-ubuntu-latest-smoke-rust-Linux-x64-24d365c7-6eb81dbf", 4, MAIN, 1),
      entry(2, `channels-Linux-${"e".repeat(64)}`, 1.4, MAIN, 2),
      entry(3, "v0-rust-parity-parity-Linux-x64-15d7adf4-2d49c7d0", 4),
    ];
    expect(ids(list, new Set())).toEqual([2]);
    expect(ids([...list, entry(4, "v0-rust-x-build-Linux-x64-15d7adf4-2d49c7d0", 1)], new Set())).toEqual([2, 1]);
    expect(CAP).toBe(10e9);
  });

  function workflowGaps(text: string): string[] {
    type W = Doc & {
      on?: { workflow_run?: { workflows?: string[] }; schedule?: unknown[] };
      permissions?: Record<string, string>;
    };
    const doc = parse(text) as W;
    const out: string[] = [];
    if (JSON.stringify(doc.permissions) !== '{"actions":"write"}') out.push("the token can do more than delete caches");
    // A push to main has a ceiling of jobs at once: the run after the warmer, which starts on each one, covers it.
    if (doc.on && "push" in doc.on) out.push("takes a machine on every push to main");
    if (!doc.on?.schedule?.length) out.push("no hourly run");
    for (const file of ["server-rs", "sidecar-smoke", "channels", "ci-cache-warm"]) {
      const name = read(`.github/workflows/${file}.yml`).match(/^name: (.*)$/m)![1]!;
      if (!doc.on?.workflow_run?.workflows?.includes(name)) out.push(`no run after ${name}`);
    }
    for (const job of Object.values(doc.jobs ?? {})) {
      const checkout = job.steps?.find((s) => s.uses?.startsWith("actions/checkout@"));
      if (checkout?.with?.ref !== "${{ github.event.repository.default_branch }}") out.push("runs code that is not of main");
    }
    return out;
  }
  const PRUNE = read(".github/workflows/ci-cache-prune.yml");
  it("the workflow runs the code of main, with one permission", () => expect(workflowGaps(PRUNE)).toEqual([]));

  it("mutation: a run on every push to main, red", () => {
    const m = PRUNE.replace("  schedule:\n", "  push:\n    branches: [main]\n  schedule:\n");
    expect(m).not.toBe(PRUNE);
    expect(workflowGaps(m)).toContain("takes a machine on every push to main");
  });

  it("mutation: no run after the warmer, red", () => {
    const m = PRUNE.replace(', "Warm the shared CI caches"', "");
    expect(m).not.toBe(PRUNE);
    expect(workflowGaps(m)).toContain("no run after Warm the shared CI caches");
  });

  it("mutation: a second permission, red", () => {
    const m = PRUNE.replace("  actions: write\n", "  actions: write\n  contents: write\n");
    expect(m).not.toBe(PRUNE);
    expect(workflowGaps(m)).toContain("the token can do more than delete caches");
  });

  it("mutation: the checkout of the run that triggered it, red", () => {
    const m = PRUNE.replace("ref: ${{ github.event.repository.default_branch }}", "ref: ${{ github.event.workflow_run.head_sha }}");
    expect(m).not.toBe(PRUNE);
    expect(workflowGaps(m)).toContain("runs code that is not of main");
  });
});
