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
