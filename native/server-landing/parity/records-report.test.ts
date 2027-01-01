/**
 * The Rust delivery-report checks and probe against what Bun answered on the
 * same inputs, recorded in `records-report.cases.json` (the large sets as
 * hashes): extraction, the checks with an injected probe described as data, and
 * the real probe on temporary git repositories, whose commits have a fixed date.
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml
 *   bun test ./native/server-landing/parity/records-report.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { BUN_CASES, STRESS, fixtureReports, generated } from "./records-report-corpus";
import { recordedCases } from "../../recorded";

const DRIVER = process.env.TOPICS_RECORDS_REPORT_DRIVER ?? join(
  process.env.CARGO_TARGET_DIR ?? join(import.meta.dir, "../target"),
  "release", process.platform === "win32" ? "driver_records_report.exe" : "driver_records_report");

interface Scene {
  root: string;
  reports: string[];
  knownRoots?: string[];
  home?: string;
  knownIds?: string[];
  board?: { selfId: string; blockedBy: [string, string | null][] };
  prepare?: boolean;
}

function startDriver(env: NodeJS.ProcessEnv = { ...process.env }) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml`);
  const child = spawn(DRIVER, [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask: <T = any>(message: unknown) => new Promise<T>((done) => {
      waiting.push((line) => done(JSON.parse(line) as T));
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    }),
    stop: () => void child.stdin!.end(),
  };
}

/** The folders of this run, by the name of the scratch: the cases hold the name. */
const roots: Record<string, string> = {};
const cases = recordedCases(import.meta.path, roots);

/** Keys in one order, so that two equal values have one hash. */
const sorted = (value: unknown): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
const hash = (value: unknown) => String(Bun.hash(sorted(value)));

let driver: ReturnType<typeof startDriver>;
const scratches: string[] = [];
function scratch(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `report-parity-${name}-`)));
  scratches.push(dir);
  roots[name] = dir;
  return dir;
}

beforeAll(() => { driver = startDriver(); });
afterAll(() => {
  driver?.stop();
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});

const KNOWN = [
  "33d7406100000000", "83439716aaaaaaaa", "65ed253fbbbbbbbb", "157b364b0000000000000000000000aa",
  "00000000000000000000000000000001", "a1b2c3d4ffff", "50f3015206",
];
const BOARD: NonNullable<Scene["board"]> = {
  selfId: "aaaa",
  blockedBy: [["157b364b0000000000000000000000aa", null], ["33d7406100000000", "aaaa"], ["00000000000000000000000000000001", "bbbb"]],
};

const corpus = () => [...BUN_CASES, ...STRESS, ...fixtureReports(), ...generated(5000, 1)];

/** One hash per report; the first disagreement only, thousands of them are unreadable. */
function same(key: string, reports: string[], got: unknown[]) {
  expect(got.length).toBe(reports.length);
  const want = cases.take<string[]>(key);
  expect(want.length).toBe(reports.length);
  const at = got.findIndex((value, i) => hash(value) !== want[i]);
  expect(at < 0 ? null : { report: reports[at], got: got[at] }).toBeNull();
}

describe("extraction", () => {
  for (const knownIds of [undefined, KNOWN]) {
    test(`claims and git questions, ${knownIds ? "with" : "without"} the board ids`, async () => {
      const reports = corpus();
      expect(STRESS.length).toBeGreaterThanOrEqual(40);
      const got = await driver.ask<unknown[]>({ op: "claims", reports, knownIds });
      same(`claims ${knownIds ? "with" : "without"} ids`, reports, got);
    }, 60_000);
  }
});

type Spec = {
  seed?: number; allMissing?: boolean; missing?: string[]; absent?: string[]; unwritten?: string[];
  unverifiable?: Record<string, string[]>; locations?: Record<string, string[]>;
  offMain?: Record<string, { repo: string; branches: string[] }>;
  migrations?: string[]; texts?: Record<string, string>; lines?: Record<string, string>;
};

const MIGRATIONS = [
  "001-a.sql", "054-app-settings.sql", "055-other.sql", "097-altro.sql", "098-mio.sql", "101-b.sql",
  "20260821000500-c.sql", "readme", "999x.sql",
];
const TEXTS = { "054-app-settings.sql": "CREATE TABLE app_settings (dispatchIdleMin)", "098-mio.sql": "ADD COLUMN done_actor TEXT" };

async function sameFindings(reports: string[], spec: Spec, knownIds?: string[], board?: Scene["board"]) {
  const got = await driver.ask<unknown[]>({ op: "check", reports, probe: spec, knownIds, board });
  same(`check ${hash({ spec, knownIds, board, reports: reports.length })}`, reports, got);
  return (got as Array<Array<{ code: string }>>).flat().map((f) => f.code);
}

describe("checks with an injected probe", () => {
  test("seeded answers over the whole corpus reach every finding code", async () => {
    const reports = corpus();
    const codes = new Set<string>();
    for (let seed = 0; seed < 8; seed++) {
      const spec: Spec = { seed, migrations: seed === 7 ? [] : MIGRATIONS, texts: TEXTS };
      for (const code of await sameFindings(reports, spec, seed % 2 ? KNOWN : undefined, seed % 3 ? BOARD : undefined)) codes.add(code);
    }
    expect([...codes].sort()).toEqual([
      "card-missing", "card-not-blocked", "file-missing", "line-lacks-symbol", "migration-belongs-elsewhere",
      "migration-missing", "nothing-to-check", "sha-missing", "sha-off-main", "sha-unverifiable", "symbol-never-written",
    ]);
  }, 120_000);

  test("the cases of the Bun tests, with their probes", async () => {
    const all = [...BUN_CASES, ...STRESS, ...fixtureReports()];
    const known = ["157b364b0000000000000000000000aa"];
    const specs: Spec[] = [
      {},
      { allMissing: true },
      { migrations: ["054-app-settings.sql"], lines: { "server/services/tasks.ts:1": "x" } },
      { migrations: ["097-altro.sql", "098-mio.sql"], texts: TEXTS },
      { migrations: ["001-a.sql", "101-b.sql", "20260821000500-c.sql"] },
      { offMain: { ab12cd34ef56: { repo: "~/.claude/notes", branches: ["topics/r3-letture"] } } },
      { offMain: { ab12cd34ef56: { repo: "x", branches: [] } } },
      { missing: ["ab12cd34ef56"], offMain: { ab12cd34ef56: { repo: "x", branches: [] } } },
      { allMissing: true, locations: { fee32d7e: ["~/repo"] }, unverifiable: { a1b2c3d4: ["~/q"] } },
      { absent: ["inventato.ts", "a.ts"], unwritten: ["mioSimbolo", "dispatchIdleMin"] },
    ];
    for (const spec of specs) {
      await sameFindings(all, spec);
      await sameFindings(all, spec, known, BOARD);
    }
    for (const by of [null, "aaaa"]) {
      await sameFindings(all, {}, known, { selfId: "aaaa", blockedBy: [["157b364b0000000000000000000000aa", by]] });
    }
    // A key written twice: the position of the first, the value of the last.
    await sameFindings(all, {}, known, { selfId: "aaaa", blockedBy: [["157b364b1", "aaaa"], ["157b364b2", null], ["157b364b1", null]] });
    await sameFindings(all, {}, [], undefined);
  }, 60_000);

  test("time per 1000 reports", async () => {
    const reports = [...fixtureReports(), ...generated(5000, 7)];
    const spec: Spec = { seed: 3, migrations: MIGRATIONS, texts: TEXTS };
    await driver.ask({ op: "bench", reports, probe: spec, knownIds: KNOWN, board: BOARD });
    const b = await driver.ask<{ ms: number; findings: number }>({ op: "bench", reports, probe: spec, knownIds: KNOWN, board: BOARD });
    const per = (ms: number) => ((ms * 1000) / reports.length).toFixed(2);
    console.log(`checkReport, ms per 1000 reports (${reports.length}, ${Math.round(reports.join("").length / reports.length)} chars each): Rust ${per(b.ms)}`);
    expect(b.findings).toBe(cases.take("bench findings"));
  }, 60_000);
});

// ---- the real probe on temporary repositories --------------------------------

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function write(root: string, file: string, content = "fixture\n"): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

function init(root: string, branch = "main"): string {
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", branch);
  git(root, "config", "user.name", "Synthetic");
  git(root, "config", "user.email", "synthetic@example.invalid");
  return root;
}

function commit(root: string, file: string, content?: string): string {
  write(root, file, content);
  git(root, "add", "-A", "-f", file);
  git(root, "commit", "-q", "--allow-empty", "-m", `fixture ${file}`);
  return git(root, "rev-parse", "HEAD");
}

const repo = (root: string) => {
  init(root);
  commit(root, "card.txt");
  return root;
};

/** The migrations come in the order the file system lists the folder, which differs from one machine to another. */
const listed = <T extends object>(answer: T): T => {
  const { migrations } = answer as { migrations?: string[] };
  return migrations ? { ...answer, migrations: [...migrations].sort() } : answer;
};

/** The probe of the crate remembers across scenes: they are asked in the order they were recorded. */
async function sameProbe(scene: Scene) {
  const want = cases.take<{ findings: Array<Array<{ code: string }>> }>("probe");
  const rust = await driver.ask({ op: "probe", ...scene });
  expect({ reports: scene.reports, ...listed(rust) }).toEqual({ reports: scene.reports, ...listed(want) });
  return { codes: want.findings.flat().map((f) => f.code) };
}

describe("the real probe", () => {
  test("files, lines, migrations, symbols and local names of one repository", async () => {
    const base = scratch("one");
    const card = init(join(base, "repo"));
    const home = join(base, "home");
    write(home, ".claude/projects/-some-project/memory/MEMORY.md", "- index\n");
    write(home, "notes/outside.md");
    write(card, ".gitignore", "CLAUDE.md\ndocs/*\n!CHANGELOG.md\n");
    write(card, ".github/ci.yml", "on: push\n");
    write(card, "server/db/migrations/054-app-settings.sql", "CREATE TABLE app_settings (x);\n");
    write(card, "server/db/migrations/055-other.sql", "\ufeffCREATE TABLE other (y);\n");
    write(card, "server/db/migrations/20260818052603-z.sql", "-- z\n");
    write(card, "server/db/migrations/010-ten.sql", "-- ten\n");
    write(card, "server/db/migrations/sub/x.txt");
    write(card, "src/routes/tasks.ts", "one dispatchIdleMin\ntwo\r\nthree è\n");
    write(card, "bom.ts", "\ufefffirst line\n");
    write(card, "città.md");
    commit(card, "app.ts", "export {};\n");
    git(card, "add", "-A");
    git(card, "commit", "-q", "-m", "all");
    commit(card, "a.ts", "export const keptSymbol = 1;\nexport const goneSymbol = 2;\n");
    const head = commit(card, "a.ts", "export const keptSymbol = 1;\n");
    write(card, "b.ts", "export const worktreeOnlySymbol = 3;\n");
    const short = head.slice(0, 7);

    const reports = [
      ...BUN_CASES,
      `Fatto (commit ${short}). Il predicato sta in \`src/routes/tasks.ts:1\`, \`dispatchIdleMin\`.`,
      `commit ${head}: \`tasks.ts:2\` \`dispatchIdleMin\`, routes/tasks.ts:3, tasks.ts:99, tasks.ts:0, \`bom.ts:1\` \`first\``,
      `commit ${head}: \`src/routes/tasks.ts:2\` \`dispatchIdleMin\`, src/routes/tasks.ts:3, src/routes/tasks.ts:99, src/routes/tasks.ts:0`,
      `commit ${head.slice(0, 12)} e sha ${"0".repeat(7)}deadbee e ${card}/a.ts e ${card}/nope.ts`,
      "migration 054 aggiunge `app_settings`; migration 055 `other`; migration 010; migration 011; migration 099; migration 056",
      "migration 054 aggiunge `neverThere`",
      "`worktreeOnlySymbol`",
      "`goneSymbol` e `neverEverWritten`",
      `\`~/notes/outside.md\` ~/notes/missing.md ${home}/notes/outside.md /nonexistent/abs.md città.md b.ts ./b.ts /b.ts`,
      "nessuna/CLAUDE.md docs/CLAUDE.md src/CLAUDE.md x/../CHANGELOG.md ../CLAUDE.md `.github/ci.yml` ci.yml",
    ];
    for (const report of reports) await sameProbe({ root: card, reports: [report], home });
    const together = await sameProbe({ root: card, reports, home, knownIds: KNOWN, board: BOARD });
    for (const code of ["sha-missing", "file-missing", "line-lacks-symbol", "symbol-never-written", "migration-missing", "migration-belongs-elsewhere"]) {
      expect(together.codes).toContain(code);
    }
    await sameProbe({ root: card, reports, home, prepare: false });
  }, 180_000);

  test("off main: another repository, a clone, no main at all, no branch at all", async () => {
    const base = scratch("off");
    const card = repo(join(base, "card"));
    const other = repo(join(base, "notes"));
    git(other, "checkout", "-q", "-b", "topics/r3-letture");
    const onBranch = commit(other, "b.txt", "b\n");
    for (const name of ["x1", "x2", "x3"]) git(other, "branch", name);

    const trunk = init(join(base, "trunk"), "trunk");
    const onTrunk = commit(trunk, "t.txt");

    const loose = repo(join(base, "loose"));
    const gone = commit(loose, "l.txt");
    git(loose, "reset", "-q", "--hard", "HEAD~1");

    const upstream = repo(join(base, "upstream"));
    const clone = join(base, "clone");
    git(base, "clone", "-q", upstream, clone);
    git(clone, "config", "user.name", "Synthetic");
    git(clone, "config", "user.email", "synthetic@example.invalid");
    git(clone, "checkout", "-q", "-b", "feature");
    const inClone = commit(clone, "c.txt");

    const home = base;
    const knownRoots = [other, trunk, loose, clone, "relative/ignored"];
    const report = (dir: string, sha: string) => `Fatto in ${dir}: commit ${sha}.`;
    const first = await sameProbe({ root: card, reports: [report(other, onBranch)], home, knownRoots });
    expect(first.codes).toEqual(["sha-off-main"]);
    for (const [i, [dir, sha]] of [[trunk, onTrunk], [loose, gone], [clone, inClone]].entries()) {
      const fresh = repo(join(base, `card-${i}`));
      await sameProbe({ root: fresh, reports: [report(dir!, sha!)], home, knownRoots });
    }
    git(other, "checkout", "-q", "main");
    git(other, "merge", "-q", "--ff-only", "topics/r3-letture");
    const after = await sameProbe({ root: repo(join(base, "card2")), reports: [report(other, onBranch)], home, knownRoots });
    expect(after.codes).toEqual([]);

    const own = repo(join(base, "own"));
    git(own, "checkout", "-q", "-b", "topics/feature");
    const mine = commit(own, "m.txt");
    expect((await sameProbe({ root: own, reports: [`Fatto: commit ${mine}.`], home })).codes).toEqual([]);
  }, 120_000);

  test("repositories named by the reports: paths, names, nesting, memory of roots", async () => {
    const home = scratch("multi");
    const roots = {
      card: join(home, "Projects", "card-worktree"),
      notes: join(home, ".claude", "notes"),
      appdata: join(home, ".app-data"),
      topics: join(home, "Projects", "topics-app"),
      delegate: join(home, "Projects", "notes-delegate-router"),
    };
    for (const root of Object.values(roots)) repo(root);
    const nested = repo(join(roots.notes, "private"));
    const nestedSha = commit(nested, "n.txt", "nested\n");
    const hub = repo(join(home, "tools", "usage-hub"));
    const hubSha = commit(hub, "src/queue.mjs", "q\n");
    const outside = repo(scratch("outside"));
    const outsideSha = commit(outside, "o.txt", "o\n");
    const notesSha = commit(roots.notes, "claims/j.txt", "j\n");
    const appSha = commit(roots.appdata, "claims/a.txt", "a\n");

    const nonGit = ["someone", "Songs", "edm-contratto"].map((name) => join(home, "Projects", name));
    for (const dir of nonGit) mkdirSync(dir, { recursive: true });
    const knownRoots = [...Object.values(roots), ...nonGit];
    let next = 0;
    const fresh = () => repo(join(home, `isolated-${next++}`));
    const invented = "0000000deadbee1";

    const reports = [
      `Commit ${notesSha} (main di ~/.claude/notes) … commit ${appSha.slice(0, 7)} su main di ~/.app-data.`,
      `Commit ${notesSha} del repo notes. Commit ${appSha} in .app-data, commit ${invented} in Songs.`,
      `Fatto per someone (commit ${invented}).`,
      `Fatto per NOTES-DELEGATE-ROUTER (commit ${invented}).`,
      `Commit ${nestedSha} (notes/private).`,
      `Commit ${nestedSha} in ${join(nested, "n.txt")}.`,
      `Commit ${nestedSha} in ${join(roots.notes, "README.md")}.`,
      `Test aggiornato (commit ${hubSha}) in tools/usage-hub/src/queue.mjs.`,
      `Test aggiornato (commit ${outsideSha}) in ${join(outside, "o.txt")}.`,
      `Commit ${invented} in ${join(nonGit[1]!, "src", "proof.ts")}.`,
      `Commit ${invented}. ${join(roots.card, ".git", "hooks", "pre-push")} /private/var/root`,
      `Prima riga con ${notesSha}\nSeconda con ${appSha}\n\n~/.claude/notes è il repo.\n\n${invented}`,
      `${notesSha} e ${appSha}: vedi ~/.app-data poi topics-app. Altro: ${invented} in ~/Projects/nulla/x.ts`,
      `İİİİ ${notesSha} è qui. Poi ~/.app-data 😀 ${appSha}\n\n😀 ~/.claude/notes/claims/j.txt`,
    ];
    for (const report of reports) {
      await sameProbe({ root: fresh(), reports: [report], home, knownRoots });
      await sameProbe({ root: fresh(), reports: [report], home });
    }
    await sameProbe({ root: fresh(), reports, home, knownRoots });
    await sameProbe({ root: fresh(), reports, home, knownRoots: [roots.notes, nested] });

    // The second question on a card remembers the roots the first one found.
    const remembering = fresh();
    await sameProbe({ root: remembering, reports: [`Commit ${hubSha} in tools/usage-hub/src/queue.mjs.`], home });
    const again = await sameProbe({ root: remembering, reports: [`Commit ${hubSha.slice(0, 10)} di usage-hub.`], home });
    expect(again.codes).not.toContain("sha-missing");
  }, 240_000);

  test("caps: many paths, more than 64 cited repositories, more than 48 searched", async () => {
    const home = scratch("caps");
    const card = repo(join(home, "card"));
    const folders = Array.from({ length: 50 }, (_, i) => join(home, "paths", `p-${i}`));
    for (const dir of folders) mkdirSync(dir, { recursive: true });
    const cited = repo(join(home, "cited-after-many-paths"));
    const sha = commit(cited, "proof.txt", "p\n");
    await sameProbe({ root: card, reports: [`Commit ${sha} in ${[...folders.map((d) => join(d, "missing.ts")), join(cited, "proof.txt")].join(" ")}.`], home });
    await sameProbe({ root: card, reports: [`Fatto (commit 0000000deadbee1). ${folders.map((d) => join(d, "missing.ts")).join(" ")}`], home });

    const markers = Array.from({ length: 70 }, (_, i) => join(home, "overflow", `repo-${i}`));
    for (const root of markers) mkdirSync(join(root, ".git"), { recursive: true });
    const over = await sameProbe({
      root: repo(join(home, "card-over")),
      reports: [`Commit 0000000deadbee1. Repo citati: ${markers.map((r) => join(r, ".git", "hooks", "pre-commit")).join(" ")}`, "Commit 0000000deadbee2."],
      home,
    });
    expect(over.codes).toContain("sha-unverifiable");

    const source = repo(join(home, "overflow-source"));
    const target = repo(join(home, "notes-delegate-router"));
    const targetSha = commit(target, "proof.txt", "t\n");
    const linked = Array.from({ length: 58 }, (_, i) => {
      const dir = join(home, `linked-${i}`);
      write(dir, ".git", `gitdir: ${join(source, ".git")}\n`);
      return dir;
    });
    const knownRoots = [...linked, target];
    const last = await sameProbe({ root: repo(join(home, "card-last")), reports: [`Commit ${targetSha} del repo notes-delegate-router.`], home, knownRoots });
    expect(last.codes).not.toContain("sha-missing");
    await sameProbe({ root: repo(join(home, "card-none")), reports: ["commit 0000000deadbee1"], home, knownRoots });
    const named = linked.map((dir) => `${dir}/x.ts`).join(" ");
    await sameProbe({ root: repo(join(home, "card-named")), reports: [`Commit ${targetSha}: ${named}`], home, knownRoots });
  }, 240_000);

  test("a git that answers badly or cannot be asked never accuses", async () => {
    const home = scratch("broken");
    const report = "commit 0000000deadbee1, `inventato.ts`, `neverWritten`, migration 099";
    const unknown = await sameProbe({ root: join(home, "gone"), reports: [report], home });
    expect(unknown.codes).toEqual(["sha-unverifiable"]);
    const plainDir = join(home, "plain");
    mkdirSync(plainDir);
    await sameProbe({ root: plainDir, reports: [report], home });
    const broken = repo(join(home, "broken"));
    writeFileSync(join(broken, ".git", "config"), "[[[\n");
    const empty = join(home, "empty-marker");
    mkdirSync(join(empty, ".git"), { recursive: true });
    const card = repo(join(home, "card"));
    for (const other of [broken, empty, plainDir]) {
      await sameProbe({ root: repo(join(home, `card-${other.split("/").at(-1)}`)), reports: [`${report} in ${other}/x.ts`], home, knownRoots: [other] });
    }
    await sameProbe({ root: broken, reports: [report], home });
    await sameProbe({ root: card, reports: [report], home, knownRoots: [broken, empty, plainDir] });
  }, 120_000);

  test("with no git on the PATH everything is unverifiable, not missing", async () => {
    const home = scratch("nogit");
    const card = repo(join(home, "card"));
    const env = { ...process.env, PATH: join(home, "no-bin") };
    const scene: Scene = { root: card, reports: ["commit 0000000deadbee1 in `inventato.ts`, `neverWritten`"], home };
    const bun = cases.take<{ findings: Array<Array<{ code: string }>> }>("probe without git");
    const bare = startDriver(env);
    const rust = await bare.ask({ op: "probe", ...scene });
    bare.stop();
    expect(rust).toEqual(bun);
    expect(bun.findings.flat().map((f) => f.code)).toEqual(["sha-unverifiable"]);
  }, 60_000);
});
