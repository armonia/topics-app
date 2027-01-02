/**
 * Area `housekeeping` of the slice: Rust against the answers recorded from the
 * Bun server (`parity_housekeeping.cases.json`), errors included. Everything that
 * moves or removes works in folders made here.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml
 *   bun test ./native/server-system-around/parity_housekeeping.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { recordedCases } from "../recorded";
import { startDriver } from "./driver_housekeeping";

/** Git of the fixtures: the isolation the preload put in this process goes with it. */
const gitEnv = () => ({ ...(process.env as Record<string, string>) });

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-housekeeping-")));
process.env.TZ = "UTC";
const driver = startDriver({ PATH: process.env.PATH, HOME: join(root, "home"), TZ: "UTC" });
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const cases = recordedCases(import.meta.path, { root, tmp: tmpdir(), "user home": homedir(), repo: process.cwd() });
const was = cases.take;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
let made = 0;
const dir = () => {
  const d = join(root, `d${made++}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const write = (path: string, text: string | Buffer = "x", ageDays?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (ageDays !== undefined) utimesSync(path, (NOW - ageDays * DAY) / 1000, (NOW - ageDays * DAY) / 1000);
};
/** One time on every entry under `d`: a recorded listing does not move with the clock. */
function pinTimes(d: string): void {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const path = join(d, e.name);
    if (e.isDirectory()) pinTimes(path);
    lutimesSync(path, (NOW - 30 * DAY) / 1000, (NOW - 30 * DAY) / 1000);
  }
}
/** Every path under `d`, relative, folders with a slash. */
function tree(d: string, at = d): string[] {
  if (!existsSync(at)) return [];
  return readdirSync(at, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? [`${relative(d, join(at, e.name))}/`, ...tree(d, join(at, e.name))] : [relative(d, join(at, e.name))]))
    .sort();
}
const failure = async (run: () => unknown) => {
  try {
    await run();
    return "no error";
  } catch {
    return "error";
  }
};
/** Two identical copies of a fixture: Rust works on the second, the first was Bun's when the answers were recorded. */
function twins(fill: (d: string) => void): [string, string] {
  const a = dir();
  const b = dir();
  fill(a);
  fill(b);
  return [a, b];
}
const under = (base: string, value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(base, "<base>"));

describe("retention", () => {
  test("TOPICS_BACKUP_KEEP, log and media days read the same", async () => {
    for (const raw of [undefined, "", "0", "-2", "1", "2", "5", "7.9", "abc", "1e2", "0x10", " 4 ", "Infinity", "inf", "nan", "-0.5", "14"]) {
      expect(await driver.call("keepCount", { raw: raw ?? null })).toEqual(was("keep count"));
      expect(await driver.call("logDays", { raw: raw ?? null })).toEqual(was("log days"));
      expect(await driver.call("mediaDays", { raw: raw ?? null })).toEqual(was("media days"));
    }
  });

  test("which automatic and pre-restart copies are expired", async () => {
    const names = [
      ...["20261201", "20261202-0900", "20261203-090000", "20261205", "20261210", "20261218", "20261299"].flatMap((d) => [`topics-pre-abcdef0-${d}.db`, `topics-pre-abcdef0-${d}.db-wal`]),
      "topics-pre-abcdef0-1234567-20261101.db", "topics-pre-manual-copy.db", "notes.txt",
      ...["2026-12-01-0100", "2026-12-02-0100", "2026-12-03-0100", "2026-12-04-0100", "2026-12-19-0100"].flatMap((d) => [`topics-${d}-pre-abcdef0.db.zst`, `topics-${d}-pre-abcdef0.db`]),
      "topics-2026-12-01-0100-pre-words.db.zst", "topics-2026-12-01.db.zst",
    ];
    const entries = names.map((name) => ({ id: `/x/${name}`, name }));
    for (const keep of [-1, 0, 1, 3, 5, 100]) {
      expect(await driver.call("expired", { entries, keep, now: NOW })).toEqual(was("expired backups"));
      expect(await driver.call("expired", { entries, keep, now: NOW, restart: true })).toEqual(was("expired restart copies"));
      expect(await driver.call("expired", { entries, keep, now: NOW, minAge: 0 })).toEqual(was("expired with no minimum age"));
    }
  });

  test("pruning moves the same files to the same trash, or nothing", async () => {
    for (const empty of [false, true]) {
      for (const dry of [false, true]) {
        const [, b] = twins((home) => {
          for (const day of ["01", "02", "03", "04", "05"]) {
            write(join(home, "db-backups", `topics-pre-abcdef0-202612${day}.db`), empty && day === "05" ? "" : "data");
            write(join(home, "db-backups", `topics-pre-abcdef0-202612${day}.db-shm`));
            write(join(home, "backups", `topics-2026-12-${day}-0100-pre-abcdef0.db.zst`), empty && day === "05" ? "" : "data");
          }
          for (const day of ["20261201", "20261215", "notaday"]) write(join(home, "trash", day, "f"));
          write(join(home, "trash", "20261101"));
        });
        const sorted = (l: string[], base: string) => under(base, l.sort());
        for (const kind of ["backups", "restart", "purge"] as const) {
          const theirs = was(`prune ${kind} ${empty} ${dry}`);
          const ours = await driver.call("prune", { kind, home: b, dir: join(b, "backups"), now: NOW, dry, keep: null });
          expect(sorted(ours, b)).toEqual(theirs);
          expect(tree(b)).toEqual(was(`prune ${kind} ${empty} ${dry}: tree`));
        }
      }
    }
  });

  test("old logs and media, and the stat of files that vanished", async () => {
    const files = [1, 13, 14, 15, 40].map((d) => ({ id: `f${d}`, mtimeMs: NOW - d * DAY }));
    for (const days of [0, 1, 14, 30]) {
      expect(await driver.call("expiredFiles", { files, now: NOW, days })).toEqual(was("expired logs"));
      expect(await driver.call("expiredFiles", { files, now: NOW, days, media: true })).toEqual(was("expired media"));
    }
    const d = dir();
    write(join(d, "a"), "x", 3);
    write(join(d, "file"));
    const paths = [join(d, "a"), join(d, "gone")];
    expect(await driver.call("mtimes", { paths })).toEqual(was("mtimes"));
    const bad = [join(d, "file", "below")];
    expect(await failure(() => driver.call("mtimes", { paths: bad }))).toEqual(was("mtimes below a file"));
  });

  test("a state file: read, or moved aside", async () => {
    for (const text of [null, '{"a":1}', "[1]", "42", "null", "{broken", ""]) {
      const [, b] = twins((d) => text !== null && write(join(d, "s.json"), text));
      const theirs = was("state file");
      expect(await driver.call("stateFile", { file: join(b, "s.json"), now: Date.now() })).toEqual(theirs);
      const shape = (d: string) => tree(d).map((n) => n.replace(/corrupt-\d+/, "corrupt-<ms>"));
      expect(shape(b)).toEqual(was("state file: tree"));
    }
  });
});

describe("trash", () => {
  test("where the trash is and which name is free", async () => {
    for (const platform of ["darwin", "linux"]) {
      for (const home of ["/h", "", null]) {
        for (const xdg of [null, "", "/x"]) {
          expect(await driver.call("trashDir", { platform, home, xdg })).toEqual(was("trash dir"));
        }
      }
    }
    for (const [name, taken] of [["a.ts", []], ["a.ts", ["a.ts"]], ["a.ts", ["a.ts", "a 2.ts"]], ["README", ["README"]], [".env", [".env"]]] as const) {
      expect(await driver.call("trashName", { name, taken })).toEqual(was("trash name"));
    }
  });

  test("the manual move keeps the content, writes the info, and says when it cannot", async () => {
    for (const xdg of [true, false]) {
      const [, b] = twins((d) => {
        write(join(d, "p/index.ts"), "one");
        write(join(d, "q/index.ts"), "two");
        write(join(d, "folder/inner/f"), "f");
        write(join(d, "blocked"), "a file where the trash should be");
      });
      for (const path of ["p/index.ts", "q/index.ts", "folder", "missing"]) {
        // The wording of the OS error differs between runtimes; the sentence around it does not.
        const short = (r: any, base: string) => under(base, { ...r, error: r.error?.split(":")[0] });
        const theirs = was(`to trash ${xdg} ${path}`);
        const ours = await driver.call("toTrashDir", { path: join(b, path), root: join(b, "trash"), xdg });
        expect(short(ours, b)).toEqual(theirs);
      }
      const theirs = was(`to a blocked trash ${xdg}`);
      const ours = await driver.call("toTrashDir", { path: join(b, "p"), root: join(b, "blocked"), xdg });
      expect([ours.ok, ours.error.split(":")[0]]).toEqual(theirs);
      expect(tree(b)).toEqual(was(`to trash ${xdg}: tree`));
      if (xdg) {
        const info = (d: string) => under(d, readFileSync(join(d, "trash/info/index.ts.trashinfo"), "utf8").replace(/DeletionDate=.*/, ""));
        expect(info(b)).toEqual(was("trash info"));
      }
    }
    expect(await driver.call("toTrash", { path: join(root, "nope") })).toEqual(was("trash a missing path"));
  });
});

/** The rule of the cleanup, on: the file Bun's `writeCleanupRule` wrote, put in this data folder. */
function writeRule(paths: { dataDir: string }) {
  const rule = was<{ name: string; text: string }>("cleanup rule file");
  mkdirSync(paths.dataDir, { recursive: true });
  writeFileSync(join(paths.dataDir, rule.name), rule.text);
}

describe("media cleanup", () => {
  const entry = (path: string, days: number, size = 10, isDir = false) => ({ path, size, mtimeMs: NOW - days * DAY, ...(isDir ? { isDir } : {}) });

  test("the plan: junk, duplicates, videos, proofs and what always stays", async () => {
    const entries = [
      entry("/m/.git", 0, 100, true), entry("/m/live/node_modules", 9, 100, true), entry("/m/live/old.png", 9),
      entry("/m/a.png", 9), entry("/m/b.PNG", 1), entry("/m/c.png", 1, 10), entry("/m/v.mp4", 2, 30), entry("/m/new.mp4", 0.5, 31),
      entry("/m/deck.pdf", 99), entry("/m/up/f.png", 99), entry("/m/pinned.jpg", 99, 40), entry("/m/copy.jpg", 1, 40),
      entry("/m/e1.gif", 9, 0), entry("/m/e2.gif", 9, 0), entry("/m/dir/.png", 9, 50), entry("/m/proj/x.webp", 9),
    ];
    const hashes: Record<string, string> = { "/m/a.png": "h", "/m/b.PNG": "h", "/m/c.png": "other", "/m/pinned.jpg": "p", "/m/copy.jpg": "p" };
    const ctx = { personPaths: ["/m/pinned.jpg"], livePaths: [] as string[], uploadDirs: ["/m/up"], liveDirs: ["/m/live", "/m/proj"] };
    for (const rule of [{ enabled: false }, { enabled: true }, { enabled: true, dedupe: false }, { enabled: true, junkFolders: false, proofDays: 0.5 }, { enabled: true, proofDays: 30, videoDays: 30 }]) {
      const full = was("plan rule");
      const theirs = was("plan");
      expect(await driver.call("planCleanup", { entries, ctx, rule: full, now: NOW, hashes }), JSON.stringify(rule)).toEqual(theirs);
    }
  });

  test("a rule that cannot be used never turns itself on", async () => {
    for (const raw of [null, 3, "x", [], { enabled: "yes" }, { enabled: true, proofDays: 0, videoDays: 4000, dedupe: 0, junkFolders: false }, { proofDays: 2.9, videoDays: "1" }]) {
      expect(await driver.call("normalizeRule", { raw })).toEqual(was("media rule"));
    }
  });

  test("inventory and hash of a real folder", async () => {
    const d = dir();
    write(join(d, "a/b.png"), "bytes", 2);
    write(join(d, ".git/objects/x"), "12345");
    write(join(d, "node_modules/p/i.js"), "123");
    symlinkSync(join(d, "a"), join(d, "link"));
    pinTimes(d);
    const sort = (l: any[]) => l.sort((x, y) => x.path.localeCompare(y.path));
    expect(sort(await driver.call("inventory", { root: d }))).toEqual(was("inventory"));
    expect(await driver.call("sha1", { path: join(d, "a/b.png") })).toEqual(was("sha1"));
    expect(await driver.call("sha1", { path: join(d, "no") })).toEqual(was("sha1 of nothing"));
  });

  function fixture(base: string, broken = false) {
    for (const f of ["person.png", "pinned.png", "card.png", "comment.png", "old.png", "chat.png", "uploads/u.png"]) write(join(base, "media", f), f, 30);
    const db = new Database(join(base, "db.sqlite"));
    const m = (f: string) => join(base, "media", f);
    db.run("CREATE TABLE messages (id TEXT, session_key TEXT, role TEXT, content TEXT, media TEXT)");
    db.run("CREATE TABLE topics (id TEXT, session_key TEXT, archived INTEGER, project_path TEXT)");
    db.run("CREATE TABLE topic_pinned_messages (topic_id TEXT, message_id TEXT)");
    db.run("CREATE TABLE tasks (id TEXT, archived INTEGER, status TEXT, preview_image TEXT, description TEXT)");
    if (!broken) db.run("CREATE TABLE task_comments (task_id TEXT, media TEXT, content TEXT)");
    db.run("INSERT INTO messages VALUES ('1','s','user',?,NULL)", [`see MEDIA: ${m("person.png")}`]);
    db.run("INSERT INTO messages VALUES ('2','p','assistant','x',?)", [JSON.stringify([m("pinned.png")])]);
    db.run("INSERT INTO messages VALUES ('3','p','assistant',?,'[broken')", [`MEDIA:${m("chat.png")}`]);
    db.run("INSERT INTO topics VALUES ('t','p',0,NULL)");
    db.run("INSERT INTO topic_pinned_messages VALUES ('t','2')");
    db.run("INSERT INTO tasks VALUES ('k',0,'todo',?,NULL)", [m("card.png")]);
    if (!broken) db.run("INSERT INTO task_comments VALUES ('k',?,'c')", [JSON.stringify([m("comment.png")])]);
    db.close();
    writeRule({ dataDir: join(base, "data") });
    pinTimes(join(base, "media"));
  }

  test("a round moves only what it must, records it, and a broken database stops it", async () => {
    for (const broken of [false, true]) {
      const [, b] = twins((d) => fixture(d, broken));
      const paths = (d: string) => ({ mediaDir: join(d, "media"), uploadsDir: join(d, "media/uploads"), dataDir: join(d, "data") });
      const args = { ...paths(b), db: join(b, "db.sqlite"), trashRoot: join(b, "trash"), now: NOW };
      if (broken) {
        const theirs = was("round on a broken database");
        expect(await failure(() => driver.call("mediaRound", args))).toEqual(theirs);
      } else {
        const theirs = was("round");
        expect(under(b, await driver.call("mediaRound", args))).toEqual(theirs);
      }
      expect(tree(join(b, "media"))).toEqual(was("round: media left"));
    }
    // Off by default: Bun's own entry point answers null and so does ours.
    const d = dir();
    const off = { mediaDir: join(d, "media"), uploadsDir: join(d, "up"), dataDir: join(d, "data") };
    new Database(join(d, "db.sqlite")).close();
    expect(await driver.call("mediaRound", { ...off, db: join(d, "db.sqlite"), trashRoot: join(d, "t"), now: NOW })).toMatchObject({ report: was("round while off") });
  });
});

describe("temp hygiene", () => {
  test("rules, listing and removal of old, prefixed, closed folders", async () => {
    for (const raw of [null, { enabled: true, targets: "x" }, { enabled: true, targets: [{ dir: "rel", prefixes: ["abc"] }, { dir: "/", prefixes: ["abc"] }, { dir: "/tmp/x", prefixes: ["ab"] }, { dir: "/tmp/x", prefixes: ["abc", 3], olderThanDays: 0 }, { dir: "/tmp/x", prefixes: ["abc"], olderThanDays: 9.9 }] }]) {
      expect(await driver.call("tempNormalize", { raw })).toEqual(was("temp rule"));
    }
    const [a, b] = twins((d) => {
      write(join(d, "s/run-old/deep/f"), "12345", 10);
      write(join(d, "s/run-fresh/deep/f"), "x", 0);
      write(join(d, "s/run-open/f"), "x", 10);
      write(join(d, "s/other/f"), "x", 10);
      write(join(d, "s/run-file"), "x", 10);
      symlinkSync(join(d, "s/other"), join(d, "s/run-link"));
      for (const p of ["s/run-old/deep", "s/run-old", "s/run-open", "s/run-fresh/deep", "s/run-fresh"]) utimesSync(join(d, p), (NOW - 10 * DAY) / 1000, (NOW - 10 * DAY) / 1000);
    });
    const rule = (d: string, enabled: boolean) => ({ enabled, targets: [{ dir: join(d, "s"), prefixes: ["run-"], olderThanDays: 3 }, { dir: join(d, "none"), prefixes: ["run-"], olderThanDays: 3 }] });
    for (const enabled of [false, true]) {
      const theirs = was(`temp run ${enabled}`);
      const ours = await driver.call("tempRun", { rule: rule(b, enabled), now: NOW, open: [join(b, "s/run-open")] });
      expect(under(b, ours)).toEqual(theirs);
      expect(tree(b)).toEqual(was(`temp run ${enabled}: tree`));
    }
    for (const d of [a, b]) write(join(d, "data/temp-hygiene-rule.json"), JSON.stringify(rule(d, true)));
    expect(under(b, (await driver.call<string[]>("tempFolders", { dataDir: join(b, "data"), tmp: tmpdir() })).sort())).toEqual(was("temp folders"));
    expect(await driver.call("tempFolders", { dataDir: join(a, "no"), tmp: join(a, "s") })).toBeArray();
  });
});

describe("own ignored files", () => {
  test("the patterns and the porcelain parser", async () => {
    const porcelain = " M a\n!! node_modules/\n!! .env\n?? b\n!! build/x.log\n";
    expect(await driver.call("ignoredPaths", { porcelain })).toEqual(was("ignored paths"));
    for (const path of [".env", "build/.env.local", "dist/a.sqlite-wal", "x/.claude/settings.local.json", "data.db", "node_modules/a", "src/a.ts", "a.log", "x/dist-web/y", "generated/prisma", "coverage", "test-results.json", ".claude-task-summary.md", "k.pem", "mydist/a"]) {
      expect(await driver.call("precious", { path })).toEqual(was("precious"));
    }
  });

  test("on real repositories, git failing included", async () => {
    const base = dir();
    const main = join(base, "main");
    const worktree = join(base, "wt");
    const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { env: gitEnv(), encoding: "utf8" });
    mkdirSync(worktree, { recursive: true });
    mkdirSync(main, { recursive: true });
    git(worktree, "init", "-q");
    write(join(worktree, ".gitignore"), "node_modules/\nbuild/\nassets/\n*.bin\n.env\n");
    const same = async (withMain: string | null) => {
      const theirs = was("own ignored");
      expect(await driver.call("ownIgnored", { worktree, main: withMain })).toEqual(theirs);
      return theirs.result;
    };
    write(join(worktree, "node_modules/p"), "x");
    expect(await same(main)).toEqual({ ok: true, path: null });
    write(join(worktree, "assets/side.bin"), "abc");
    write(join(main, "assets/side.bin"), "abc");
    expect(await same(main)).toEqual({ ok: true, path: null });
    expect((await same(null)).ok).toBe(true);
    write(join(main, "assets/side.bin"), "abd");
    await same(main);
    write(join(main, "assets/side.bin"), "abc");
    write(join(worktree, "build/.env"), "SECRET=test");
    await same(main);
    write(join(main, "build/.env"), "SECRET=test");
    await same(main);
    symlinkSync("/nowhere", join(worktree, "assets/link"));
    await same(main);
    const notRepo = dir();
    expect(await driver.call("ownIgnored", { worktree: join(notRepo, "none"), main: null })).toMatchObject({ result: was("own ignored, no folder") });
  });

  test("past the ceilings the folder is its own", async () => {
    const [main, worktree] = [dir(), dir()];
    for (const d of [main, worktree]) {
      for (let i = 0; i < 501; i++) write(join(d, "many/f" + i), "");
      for (const f of ["big/a", "big/b"]) {
        write(join(d, f), "");
        truncateSync(join(d, f), 300 * 1024 * 1024);
      }
    }
    for (const paths of [["many"], ["big"]]) {
      expect(await driver.call("firstOwn", { paths, worktree, main })).toEqual(was("past the ceilings"));
    }
  }, 120_000);
});

describe("log buffer", () => {
  test("cursor, eviction and the line not ended yet", async () => {
    const steps: unknown[][] = [
      ["append", "one\ntw", 1000, false], ["read", 0], ["append", "o\n\nthree", 1000, false], ["read", 1],
      ["append", "whole", 1000, true], ["read", 0], ["append", "aaaa\nbbbb\ncccc\n", 8, false], ["read", 0], ["read", 2], ["read", 99],
      ["append", "0123456789abcdef", 8, false], ["read", 6], ["flush"], ["flush"], ["read", 0], ["append", "", 8, false],
      ["append", "è🎉è🎉è🎉", 9, false], ["append", "a single line longer than the cap\n", 4, false], ["read", 0],
    ];
    const theirs = was("log buffer");
    expect(await driver.call("logBuffer", { steps })).toEqual(theirs);
  });
});

describe("saving phase", () => {
  test("verdicts, broken files and confirm words", async () => {
    const d = dir();
    const doc = { risparmio: { until: "2026-12-25T00:00:00Z" }, projects: { side: { match: ["-code-side"], priority: "bassa", label: "Side" }, work: { match: ["work"], priority: "alta" }, low: { match: [3, "", "x-y"], priority: "low" } } }; // allow-non-english: keys of the shared budgets.json file
    const variants = [JSON.stringify(doc), JSON.stringify({ projects: doc.projects }), "[1]", "{broken", JSON.stringify({ risparmio: { until: "soon" }, projects: 3 }), JSON.stringify({ ...doc, risparmio: { until: "2026-12-01" } })]; // allow-non-english: keys of the shared budgets.json file
    for (const [i, text] of variants.entries()) {
      const file = join(d, `b${i}.json`);
      write(file, text);
      for (const folder of ["/u/code.side/app", "/u/work", "/u/x/y", "C:\\code\\side", "/u/none", "", null]) {
        expect(await driver.call("saving", { file, folder, now: NOW })).toEqual(was("saving"));
      }
    }
    expect(await driver.call("saving", { file: join(d, "none"), folder: "/u/work", now: NOW })).toEqual({ until: null, verdict: null, match: null });
    for (const text of ["2026-12-25T00:00:00Z", "2026-12-25", "2026-12", "2026", "2026-12-25T10:30", "2026-12-25 10:30:05.5", "2026-12-25T10:30:05.123456+02:00", "2026-12-25T10:30-0330", "2026-13-01", "2026-12-25T25:00", "2026-12-25T24:00:00Z", "soon", "", "2026-1-1"]) {
      const theirs = Date.parse(text);
      // Looser forms JavaScript also reads give null here: the brake fails open.
      if (text === "2026-1-1") continue;
      expect([text, await driver.call("isoDate", { text })]).toEqual([text, Number.isFinite(theirs) ? theirs : null]);
    }
    for (const text of ["procedi", " OK. ", "«si»", "Sì!", "vai!!", "\"ok\"", "no", "ok then", "", null]) {
      expect(await driver.call("confirm", { text })).toBe(was("confirm word"));
    }
    for (const override of [null, "", "/f.json"]) {
      expect(await driver.call("budgetsFile", { override, home: process.env.HOME })).toBe(was("budgets file"));
    }
  });
});

describe("database", () => {
  function freed(path: string, mode: string) {
    const db = new Database(path);
    db.run(`PRAGMA auto_vacuum = ${mode}`);
    db.run("CREATE TABLE t (x BLOB)");
    for (let i = 0; i < 200; i++) db.run("INSERT INTO t VALUES (zeroblob(3000))");
    db.run("DELETE FROM t");
    db.close();
  }

  test("one vacuum round: skipped, stopped or done, the same way", async () => {
    const cases = [
      { mode: "INCREMENTAL", load: 2 }, { mode: "NONE", load: 0 }, { mode: "INCREMENTAL", load: 0 },
      { mode: "INCREMENTAL", load: 0, stepPages: 20, maxPages: 50 }, { mode: "INCREMENTAL", load: 0, busyAfter: 0 },
      { mode: "INCREMENTAL", load: 0.5, stepPages: 20, busyAfter: 2 }, { mode: "INCREMENTAL", load: 0, stepPages: 20, stepMs: 80 },
    ];
    for (const c of cases) {
      const [, b] = twins((d) => freed(join(d, "v.db"), c.mode));
      const theirs = was("vacuum");
      expect(await driver.call("vacuum", { db: join(b, "v.db"), ...c, stepMs: c.stepMs ?? 0 })).toEqual(theirs);
    }
  });

  test("slow statement lines, throttled per statement", async () => {
    const calls = [
      { sql: "SELECT  *\n FROM t", method: "all", ms: 100, rows: 3, end: 0 }, { sql: "SELECT  *\n FROM t", method: "all", ms: 300, rows: 3, end: 1000 },
      { sql: "SELECT  *\n FROM t", method: "all", ms: 400, rows: 4, end: 2000 }, { sql: `SELECT ${"x".repeat(300)}`, method: "get", ms: 250.4, rows: null, end: 3000 },
      { sql: "SELECT  *\n FROM t", method: "all", ms: 900, rows: 0, end: 70_000 },
    ];
    const theirs = was("slow statements");
    expect(await driver.call("slowSql", { calls })).toEqual(theirs);
  });
});

describe("replica health", () => {
  test("verdicts on every way a copy dies", async () => {
    const lz4 = [0x04, 0x22, 0x4d, 0x18];
    const age = [...Buffer.from("age-encryption.org/v1")];
    const file = (path: string, head: number[], modifiedMs: number, bytes = 100) => ({ path, head, modifiedMs, bytes });
    const gen = (id: string, wal: unknown[], snapshots: unknown[]) => ({ id, wal, snapshots });
    const readings = [
      { generations: [], serviceErrorLines: [] },
      { generations: [gen("a", [], [])], serviceErrorLines: ["x"] },
      { generations: [gen("a", [file("w", lz4, 900)], [file("s", lz4, 100)])], serviceErrorLines: [] },
      { generations: [gen("a", [file("w", lz4, 900)], []), gen("b", [], [file("s", [2, 33, 76, 24], 5000)])], serviceErrorLines: [] },
      { generations: [gen("a", [file("w", age, 900), file("z", [], 800, 0), file("f", [1, 2], 700)], [file("s", lz4, 100)])], serviceErrorLines: ["cannot determine replica position: EOF"] },
      ...["lz4: bad magic number", "no identity matched any of the recipients", "other"].map((m) => ({ generations: [gen("a", [file("w", lz4, 900)], [])], serviceErrorLines: ["noise", `cannot determine replica position: ${m}`] })),
    ];
    for (const r of readings) {
      for (const databaseModifiedMs of [null, 1000, 120_000]) {
        const reading = { ...r, databaseModifiedMs, nowMs: 200_000 };
        expect(await driver.call("replica", { reading })).toEqual(was("replica"));
      }
    }
  });
});

describe("the server's own loop", () => {
  test("stall, profile and census lines", async () => {
    const empty = { footprintMB: null, compressedMB: null, residentMB: null, diskFaults: null, load1: 0, cpuMs: null, runnableMs: null };
    const full = { footprintMB: 564.5, compressedMB: 384, residentMB: 100.4, diskFaults: 900, load1: 11.345, cpuMs: 500, runnableMs: 1500 };
    for (const [lagMs, sample, previous] of [[900, full, empty], [1000, full, empty], [2500.5, empty, empty], [6000, full, { ...full, diskFaults: 100, cpuMs: 100, runnableMs: 200 }], [6000, full, { ...full, cpuMs: 900, runnableMs: 100 }]] as const) {
      const theirs = was("lag line");
      expect(await driver.call("lagLine", { now: NOW, lagMs, thresholdMs: 1000, sample, previous })).toEqual(theirs);
    }
    const f = (name: string | undefined, sourceURL?: string, line?: number) => ({ name, sourceURL, line });
    const traces = [{ frames: [f("a", "/r/x.ts", 3), f("b", "/other.ts", 4294967295), f("a", "/r/x.ts", 3)] }, { frames: [f("", undefined), f("b", "/other.ts", 0)] }, { frames: [] }, { frames: [f("c")] }];
    for (const [t, topN] of [[traces, 6], [traces, 1], [[], 6], [[{ frames: [] }], 6]] as const) {
      expect(await driver.call("profileLine", { traces: t, root: "/r", topN })).toEqual(was("profile line"));
    }
    const stats = { heapSize: 500 * 1048576, extraMemorySize: 200.5 * 1048576, objectCount: 12, protectedObjectCount: 3, objectTypeCounts: { Object: 5, string: 9, Array: 5, Map: 1 } };
    for (const footprintMB of [100, 2048.5, 9000]) {
      expect(await driver.call("censusLine", { now: NOW, stepMB: 2048, footprintMB, stats, topTypes: 3 })).toEqual(was("census line"));
      expect(await driver.call("stepsCrossed", { footprintMB, done: [2048] })).toEqual(was("steps crossed"));
    }
  });

  test("the watchdog takes the same steps", async () => {
    const minute = 60_000;
    const mute = (from: number, count: number, replies: (number | null)[] = []) => Array.from({ length: count }, (_, i) => ({ now: from + i * minute, replies: i === count - 1 && replies.length ? replies : [null] }));
    const scripts = [
      { ticks: [{ now: 1000, replies: [200] }, { now: 61_000, replies: [401], dry: true }, { now: 121_000, replies: [null], dry: true }] },
      { ticks: [...mute(minute, 6, [null, 200]), { now: 7 * minute, replies: [200] }] },
      { ticks: mute(minute, 6, [null, null, null, 200]), exit: 0 },
      { ticks: mute(minute, 6, [null, null, ...Array(20).fill(null), 200]), alive: true },
      { ticks: mute(minute, 6, [null, null, ...Array(20).fill(null), ...Array(20).fill(null)]), alive: true },
      { ticks: mute(minute, 6, [null, null, ...Array(20).fill(null)]), alive: false, exit: 3 },
      { ticks: mute(minute, 8), pid: 0, state: { lastRestart: minute } },
      { ticks: [{ now: minute, replies: [null] }, { now: 10 * minute, replies: [null] }] },
    ];
    for (const s of scripts) {
      const script = { pid: 42, alive: false, exit: 0, state: {}, ...s };
      // Key order of a saved state is not part of its meaning.
      const canon = (l: string[]) => l.map((x) => (x.startsWith("save ") ? Object.entries(JSON.parse(x.slice(5))).sort() : x));
      const theirs = was("watchdog");
      const ours = await driver.call<{ codes: number[]; said: string[] }>("watchdog", script);
      expect({ codes: ours.codes, said: canon(ours.said) }).toEqual(theirs);
    }
  });
});

describe("client bundle", () => {
  const page = '<html><head><link href="/assets/index-a1.css"><script src="/assets/index-b2.js"></script></head></html>\n';

  test("what keeps a folder from being served", async () => {
    const cases: Record<string, string>[] = [
      {}, { "index.html": "  " }, { "index.html": "<html>" }, { "index.html": "<html></html>" }, { "index.html": page },
      { "index.html": page, "assets/index-b2.js": "x" }, { "index.html": page, "assets/index-b2.js": "x", "assets/index-a1.css": "y" },
      { "index.html": `<html>${Array.from({ length: 8 }, (_, i) => `<script src="/assets/c${i}.js"></script>`).join("")}</html>` },
    ];
    for (const files of cases) {
      const d = dir();
      for (const [name, text] of Object.entries(files)) write(join(d, name), text);
      expect(await driver.call("missing", { dir: d })).toEqual(was("missing assets"));
      expect(await driver.call("bundleRev", { dir: d })).toBe(was("bundle rev"));
    }
    for (const [html, rev] of [[page, "r1"], [page, ""], ["<p>", "r2"]] as const) expect(await driver.call("stamp", { html, rev })).toBe(was("stamped page"));
  });

  test("unreachable assets and siblings that do not decode", async () => {
    const d = dir();
    const a = join(d, "assets");
    write(join(a, "index-a.js"), 'import("./chunk-b.js"); url(/assets/font-c.woff2)');
    write(join(a, "chunk-b.js"), '"sub/deep-d.css"');
    write(join(a, "sub/deep-d.css"), "x");
    write(join(a, "font-c.woff2"), "orphan-e.js");
    write(join(a, "orphan-e.js"), "o");
    write(join(a, "index-a.js.br"), brotliCompressSync(readFileSync(join(a, "index-a.js"))));
    write(join(a, "chunk-b.js.gz"), gzipSync("something else"));
    write(join(a, "sub/deep-d.css.br"), "not brotli");
    write(join(a, "orphan-e.js.gz"), gzipSync("o"));
    write(join(a, "lost.js.br"), "x");
    for (const roots of [["/assets/index-a.js"], ["assets/index-a.js"], ["index-a.js"], []]) {
      expect(await driver.call("unreachable", { dir: a, roots })).toEqual(was("unreachable"));
    }
    expect(await driver.call("mismatched", { dir: a })).toEqual(was("mismatched"));
    expect(await driver.call("mismatched", { dir: join(d, "no") })).toEqual([]);
  });

  test("the alarm is said once, repeated, and taken back", async () => {
    const steps = [null, "x: a", "x: a", "x: b", "x: b", null, "x: c"].map((reason, i) => ({ reason, at: 1000 + i * 400 }));
    const theirs = was("probe alarm");
    // Bun checks once when it starts; ours is asked by its owner.
    expect(await driver.call("probe", { repeatMs: 700, start: 500, steps: [{ reason: null, at: 500 }, ...steps] })).toEqual([expect.anything(), ...theirs]);
  });
});

describe("keep awake, manifest, ui state, debounce", () => {
  test("the helper of each system and when it is held", async () => {
    for (const platform of ["darwin", "linux", "win32", "freebsd"]) {
      expect(await driver.call("helper", { platform, pid: 7 })).toEqual(was("helper"));
    }
    const steps = [
      { enabled: false, working: true }, { enabled: true, working: false }, { enabled: true, working: true }, { enabled: true, working: true },
      { enabled: true, working: true, die: true }, { enabled: true, working: null }, { enabled: true, dueSoon: true, working: false }, { enabled: false, working: true },
    ];
    const theirs = was("keep awake");
    expect(await driver.call("keepAwake", { steps })).toEqual(theirs);
  });

  test("a hand-merged manifest is reordered, or put back", async () => {
    const ordered = 'import a from "./1-a.sql";\nimport b from "./2-b.sql";\n';
    for (const manifest of [ordered, "10-z.sql 9-a.sql", "2-b.sql 2-a.sql", "001-x.sql 2-y.sql"]) {
      for (const [show, regenerate, commit] of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] as const) {
        const theirs = was("manifest");
        expect(await driver.call("manifest", { text: manifest, show, regenerate, commit, stderr: "  no  " })).toEqual(theirs);
      }
    }
  });

  test("the ui_state snapshot and its retention", async () => {
    const [, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.run("INSERT INTO ui_state VALUES ('settings','{\"a\":\"è\\n\"}',NULL,3,'t')");
      db.close();
      for (let i = 0; i < 30; i++) write(join(d, "ui-state-backups", `old-${String(i).padStart(2, "0")}.json`), "{}", 60 - i);
    });
    const ours = await driver.call<{ name: string; text: string }>("snapshot", { db: join(b, "u.db"), home: b, now: Date.now() });
    const stripped = (t: string) => t.replace(/"at":"[^"]+"/, '"at":0');
    const old = (d: string) => readdirSync(join(d, "ui-state-backups")).filter((n) => n.startsWith("old-")).sort();
    const theirs = was("ui snapshot");
    expect(stripped(ours.text)).toBe(theirs.text);
    expect(ours.name).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.json$/);
    expect(old(b)).toEqual(theirs.old);
    expect(statSync(join(b, "ui-state-backups", ours.name)).mode & 0o777).toBe(0o600);
  });

  test("the canonical repair asks the owner for the same writes", async () => {
    const snapshot = { openProjectPanes: ["/link/p"], panes: { "project:/link/p": { id: "project:/link/p", projectPath: "/link/p" } }, paneOrder: ["project:/link/p"] };
    // What Bun read of the snapshot is what the Rust side is handed to write.
    const { probe, renames } = was("canonical snapshot");
    const [, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.run("INSERT INTO ui_state VALUES ('pane-store-v2',?,1,4,'t')", [JSON.stringify(snapshot)]);
      for (const r of renames) db.run("INSERT INTO ui_state VALUES (?,'{}',1,2,'t')", [r.from]);
      db.close();
    });
    const rows = (d: string) => new Database(join(d, "u.db")).query("SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key").all();
    const theirs = was("canonical repair");
    const ours = await driver.call("repair", { db: join(b, "u.db"), value: probe.value, pairs: probe.pairs, renames, now: NOW });
    expect(ours).toEqual(theirs.report);
    expect(rows(b)).toEqual(theirs.rows);
  });

  test("the debouncer refreshes at the same instants, with the same generations", async () => {
    for (const events of [[0], [0, 10, 20], [0, 60], [0, 100, 200, 300, 400], [0, 500, 505], [0, 49, 349, 1000], Array.from({ length: 50 }, (_, i) => i * 20), [0, 2, 5], [0, 2000]]) {
      const theirs = was("debounce");
      expect(await driver.call("debounce", { events })).toEqual(theirs);
    }
  });
});


describe("the cases of Bun's own tests: sampler and census", () => {
  const sample = { footprintMB: 543, compressedMB: 364, residentMB: 180, diskFaults: 1000 };

  test("the sampler's lines, ties of toFixed, and the hourly cap of profile lines", async () => {
    const traces = [{ frames: [{ name: "x", sourceURL: `${process.cwd()}/server/x.ts`, line: 1 }] }];
    const quiet = [40, 995, 1001, 6508, 287_000].map((lag, i) => ({ lag, load1: [18.5, 0.125, 2.375, 1.005, 0.5][i]!, cpu: 10_000 + i * 912, runnable: 20_000 + i * 4039 }));
    const many = Array.from({ length: 80 }, () => ({ lag: 990, load1: 0, cpu: 0, runnable: 0 }));
    const steps = [...quiet, ...many, { lag: 3_600_000, load1: 0, cpu: 0, runnable: 0 }];
    let now = 0;
    const ticks = steps.map((s) => {
      now += 10 + s.lag;
      return { at: now, sample: { ...sample, diskFaults: 940 + now % 97, cpuMs: s.cpu, runnableMs: s.runnable, load1: s.load1 }, traces };
    });
    const theirs = was("sampler");
    expect(await driver.call("sampler", { start: 0, tickMs: 10, thresholdMs: 100, root: process.cwd(), ticks })).toEqual(theirs);
    expect(theirs.filter((l) => l.includes("[LAG-PROFILE]")).length).toBeGreaterThan(60);
  });

  test("one census per crossed step, and an unreadable heap", async () => {
    const stats = { heapSize: 1000 * 1048576, extraMemorySize: 500 * 1048576, objectCount: 42, protectedObjectCount: 3, objectTypeCounts: { Object: 10, string: 30, Function: 2 } };
    const ticks = [500, 9000, 9500, null, 17000, 20000].map((footprint, i) => ({ at: NOW + i, footprint, broken: footprint === 17000 }));
    const theirs = was("census");
    expect(await driver.call("census", { ticks, stats })).toEqual(theirs);
  });
});

describe("the cases of Bun's own tests: caches", () => {
  test("the file tree cache: watched, idle, invalidated, in flight and past its cap", async () => {
    const idle = Array.from({ length: 60 }, (_, i) => ["get", "/w", 3, (i + 1) * 10_000]);
    const fill = Array.from({ length: 200 }, (_, i) => ["get", `/e${i}`, 1, 2_000_000]);
    const steps: unknown[][] = [
      ["watch", "/w", true], ["get", "/w", 3, 0], ...idle, ["get", "/w", 3, 600_000], ["invalidate", "/w"], ["get", "/w", 3, 600_000],
      ["get", "/n", 2, 0], ["get", "/n", 2, 4999], ["get", "/n", 2, 5000], ["get", "/n", 3, 5000], ["watch", "/w", false], ["get", "/w", 3, 605_000],
      ["get", "/x", 1, 0, "invalidated"], ["get", "/x", 1, 0], ["get", "/f", 1, 0, "fail"], ["get", "/f", 1, 0],
      // Past 200 entries the oldest walk goes; on a tie, the first inserted, even if walked again.
      ["invalidate", "/w"], ["invalidate", "/n"], ["invalidate", "/x"], ["invalidate", "/f"],
      ...fill, ["get", "/e0", 1, 2_005_000], ...Array.from({ length: 199 }, (_, i) => ["get", `/e${i + 1}`, 1, 2_005_000]),
      ["get", "/new", 1, 2_005_001], ["get", "/e0", 1, 2_005_002], ["get", "/e1", 1, 2_005_002],
    ];
    const theirs = was("tree cache");
    const ours = await driver.call<unknown[]>("treeCache", { steps });
    const gets = steps.filter((s) => s[0] === "get");
    const differs = gets.flatMap((g, i) => (JSON.stringify(ours[i]) === JSON.stringify(theirs[i]) ? [] : [{ step: g.slice(1), bun: theirs[i], rust: ours[i] }]));
    expect(differs.slice(0, 8)).toEqual([]);
    expect(ours.length).toBe(theirs.length);
  });

  const scenarios: { name: string; options: { ttlMs: number; timeoutMs: number; firstWaitMs: number; fallback?: string }; steps: unknown[][] }[] = [
    { name: "an expired key answers at once, then refreshes behind", options: { ttlMs: 10, timeoutMs: 5000, firstWaitMs: 100 }, steps: [["get", "k"], ["clock", 50], ["source", "k", "ok", 200], ["get", "k"], ["sleep", 500], ["get", "k"], ["loads"]] },
    { name: "fifty readers on an expired key start one refresh", options: { ttlMs: 10, timeoutMs: 5000, firstWaitMs: 100 }, steps: [["source", "k", "ok", 60], ["get", "k"], ["clock", 100], ["many", "k", 50], ["sleep", 300], ["loads"]] },
    { name: "a hung key keeps its value and does not slow the others", options: { ttlMs: 10, timeoutMs: 150, firstWaitMs: 100 }, steps: [["get", "slow"], ["get", "fast"], ["source", "slow", "ok", 1500], ["clock", 100], ["get", "slow"], ["get", "fast"], ["sleep", 400], ["clock", 200], ["get", "slow"], ["get", "fast"]] },
    { name: "cold start takes the fallback and fills in later", options: { ttlMs: 1000, timeoutMs: 60_000, firstWaitMs: 50, fallback: "loading" }, steps: [["source", "k", "ok", 300], ["get", "k"], ["sleep", 600], ["get", "k"], ["delete", "k"], ["get", "k"]] },
    { name: "cold start without a fallback waits", options: { ttlMs: 1000, timeoutMs: 5000, firstWaitMs: 10 }, steps: [["source", "k", "ok", 80], ["get", "k"]] },
    { name: "a failed refresh keeps the previous value", options: { ttlMs: 10, timeoutMs: 1000, firstWaitMs: 10 }, steps: [["get", "k"], ["source", "k", "fail", 0], ["clock", 50], ["get", "k"], ["sleep", 100], ["get", "k"]] },
    { name: "a cold load that fails, with and without patience", options: { ttlMs: 10, timeoutMs: 100, firstWaitMs: 10 }, steps: [["source", "k", "fail", 0], ["get", "k"], ["source", "s", "ok", 600], ["get", "s"]] },
  ];

  for (const s of scenarios) {
    test(`stale cache: ${s.name}`, async () => {
      const theirs = was(`stale: ${s.name}`);
      expect(await driver.call("stale", { ...s.options, steps: s.steps })).toEqual(theirs);
    });
  }
});

describe("the cases of Bun's own tests: watcher and dev reload", () => {
  test("the cap, the deleted folder, noise, other apps' data and errors", async () => {
    const maxWatchers = was("max watchers");
    const [, b] = [dir(), dir()];
    const script = (base: string) => {
      const p = (name: string) => {
        mkdirSync(join(base, name), { recursive: true });
        return join(base, name);
      };
      const oldest = p("oldest");
      const gone = p("gone");
      const rest = Array.from({ length: maxWatchers - 2 }, (_, i) => p(`p${i}`));
      const [newest, last] = [p("newest"), p("last")];
      p("last/node_modules");
      const home = p("home");
      const library = p("home/Library");
      const app = p("home/Projects/app");
      return {
        home,
        steps: [
          ...[oldest, gone, ...rest].map((d) => ["watch", d]), ["remove", gone], ["watch", newest], ["paths"],
          ["watch", last], ["paths"], ["write", join(last, "a.txt"), true], ["write", join(last, "node_modules/x"), false],
          ...[oldest, newest, last, ...rest].map((d) => ["unwatch", d]),
          ["watch", home], ["watch", library], ["watch", app], ["paths"], ["unwatch", app],
          ["watch", join(base, "missing")], ["paths"], ["lastError", "path"], ["unwatch", join(base, "missing")],
          ["setError", oldest, "permission denied", "2026-10-15T10:00:00.000Z"], ["watch", newest], ["lastError"], ["watch", newest], ["paths"],
        ] as unknown[][],
      };
    };
    const theirs = was("watcher");
    expect(under(b, await driver.call("watcher", script(b)))).toEqual(theirs);
  }, 60_000);

  test("the dev reload: off without the flag, once per new bundle, silent after stop", async () => {
    const html = (h: string) => `<html><script src="/assets/index-${h}.js"></script><link href="/assets/index-${h}.css"></html>`;
    const burst = [...Array.from({ length: 5 }, (_, i) => ["write", `chunk-${i}.js`, String(i)]), ["write", "index.html", html("BBB")], ["wait", 900]];
    const cases: { flag: boolean; steps: unknown[][] }[] = [
      { flag: false, steps: [["write", "index.html", html("BBB")], ["wait", 500]] },
      { flag: true, steps: burst },
      { flag: true, steps: [["write", "index.html", html("AAA")], ["wait", 600], ["write", "index.html", ""], ["wait", 600], ["write", "index.html", html("CCC")], ["wait", 600]] },
      { flag: true, steps: [["write", "index.html", html("BBB")], ["wait", 40], ["stop"], ["wait", 500]] },
    ];
    for (const c of cases) {
      const [, b] = twins((d) => {
        write(join(d, "public/index.html"), html("AAA"));
        if (c.flag) write(join(d, "topics-dev.json"), "{}");
      });
      const theirs = was("dev reload");
      expect(await driver.call("bundleWatch", { publicDir: join(b, "public"), stateDir: b, steps: c.steps })).toEqual(theirs);
    }
    const none = dir();
    expect(await driver.call("bundleWatch", { publicDir: join(none, "no"), stateDir: none, steps: [] })).toEqual([{ rev: null }]);
  }, 30_000);
});

describe("the cases of Bun's own tests: the rest", () => {
  test("the deferral heartbeat: written, taken back, and never fatal", async () => {
    const [, b] = twins(() => {});
    const content = (d: string) => (existsSync(join(d, "reload-deferred")) ? readFileSync(join(d, "reload-deferred"), "utf8") : null);
    const run = async (op: "touch" | "clear", sub = "") => {
      await driver.call(`${op}Reload`, { home: join(b, sub) });
    };
    await run("touch");
    // The heartbeat is the instant it was written.
    expect(Math.abs(Number(content(b)) - Date.now())).toBeLessThan(5000);
    for (const op of ["clear", "clear"] as const) {
      await run(op);
      expect(content(b)).toBeNull();
    }
    await run("touch", "no/such/home");
    expect(tree(b)).toEqual(was("heartbeat: tree"));
  });

  test("retention: hand-named copies, siblings, two hashes, the minimum age", async () => {
    const auto = (hash: string, day: string) => `topics-pre-${hash}-${day}.db`;
    const old = "topics-pre-6242e44e-266a3e1e-20261120-0947.db";
    const lists: [string[], number, number][] = [
      [[auto("aaaaaaa", "20261101"), auto("bbbbbbb", "20261102"), auto("ccccccc", "20261103"), auto("ddddddd", "20261104")], 2, NOW],
      [["pre-merge-20261117.db", "topics-pre-reasoning-translations.db", "pre-legacy-migration.db", "branches-deleted-20261101.txt", "pre-filter-repo", "canonical-share-recovery-1", auto("aaaaaaa", "20261101"), auto("bbbbbbb", "20261102")], 1, NOW],
      [[old, `${old}-shm`, auto("bbbbbbb", "20261121"), auto("ccccccc", "20261122")], 2, Date.UTC(2026, 10, 30)],
      [[auto("aaaaaaa", "20261125"), auto("bbbbbbb", "20261126")], 1, Date.UTC(2026, 10, 27)],
    ];
    const restart = ["topics-2026-11-09-0242-pre-03af6f444a.db.zst", "topics-2026-11-17-0033-pre-4c5aa519bb.db.zst", "topics-2026-11-21-1953-pre-2bce11e847.db.zst", "topics-2026-11-25-0420-pre-0abca04261.db.zst", "topics-2026-11-30-1947-pre-51ce1eba92.db", "topics-2026-11-01.db.zst", "topics-2026-11-08-1624-pre-conversazione-condivisa.db.zst", "topics-2026-10-26-pre-465-473.db.zst", "pre-riavvio-2026-10-27-1725.db.zst"];
    const recent = ["01", "02", "03", "04", "05"].map((h) => `topics-2026-11-29-${h}00-pre-abcdef1234.db`);
    const pair = ["topics-2026-11-01-0100-pre-abcdef1234.db", "topics-2026-11-01-0100-pre-abcdef1234.db.zst", ...restart.slice(2, 5)];
    for (const [names, keep, now] of [...lists, [restart, 3, Date.UTC(2026, 11, 1)], [recent, 3, Date.UTC(2026, 11, 1)], [pair, 3, Date.UTC(2026, 11, 1)]] as [string[], number, number][]) {
      const entries = names.map((name) => ({ id: name, name }));
      expect(await driver.call("expired", { entries, keep, now })).toEqual(was("hand-named backups"));
      expect(await driver.call("expired", { entries, keep, now, restart: true })).toEqual(was("hand-named restart copies"));
    }
  });

  test("media: one copy of an old original and its recent twin, a person's file, nothing outside", async () => {
    const d = dir();
    write(join(d, "f/orig.png"), "dup-body", 60);
    write(join(d, "f/copy.png"), "dup-body", 1);
    write(join(d, "a/mine.png"), "p3", 90);
    pinTimes(d);
    // Bun's inventory and hashes are what both planners were given.
    const { inventory, hashes } = was("twins: inventory");
    for (const personPaths of [[], [join(d, "a/mine.png")]]) {
      const rule = was("twins: rule");
      const ctx = { personPaths, livePaths: [], uploadDirs: [] };
      const theirs = was("twins: plan");
      expect(await driver.call("planCleanup", { entries: inventory, ctx, rule, now: NOW, hashes })).toEqual(theirs);
    }
    const [a, b] = twins((x) => write(join(x, "trash/elsewhere.png")));
    for (const base of [a, b]) mkdirSync(join(base, "root"), { recursive: true });
    const verdicts = (base: string) => [join(base, "trash/elsewhere.png"), join(base, "root"), join(base, "root/gone.png")].map((path) => ({ path, size: 1, reason: "old-proof" as const }));
    const theirs = was("outside the root");
    expect(under(b, await driver.call("applyCleanup", { verdicts: verdicts(b), root: join(b, "root"), logFile: join(b, "log.json"), trashRoot: join(b, "bin"), now: NOW }))).toEqual(theirs);
    expect(tree(b)).toEqual(was("outside the root: tree"));
    const unreadable = dir();
    write(join(unreadable, "media/a/mine.png"), "p", 400);
    const paths = { mediaDir: join(unreadable, "media"), uploadsDir: join(unreadable, "up"), dataDir: join(unreadable, "data") };
    writeRule(paths);
    new Database(join(unreadable, "empty.db")).close();
    expect(await failure(() => driver.call("mediaRound", { ...paths, db: join(unreadable, "empty.db"), trashRoot: join(unreadable, "t"), now: NOW }))).toBe("error");
    expect(was("an unreadable database")).toBe("error");
    expect(existsSync(join(unreadable, "media/a/mine.png"))).toBe(true);
  });

  test("own ignored files: identical copies, precious names, sidecar folders", async () => {
    const d = dir();
    write(join(d, "wt/.env"), "A=1\n");
    write(join(d, "main/.env"), "A=1\n");
    const same = async (paths: string[], worktree: string, main: string | null) =>
      expect(await driver.call("firstOwn", { paths, worktree, main })).toEqual(was("first own"));
    await same(["node_modules", "a/dist", "x.log", "b/.DS_Store", "tsconfig.tsbuildinfo", "c/__pycache__"], "/nope", null);
    await same(["node_modules", ".claude/settings.local.json"], "/nope", null);
    await same([".open-next", "generated/prisma", "dist-electron", "test-results.json"], "/nope", null);
    await same(["dist/.env.local"], "/nope", null);
    await same([".env"], join(d, "wt"), join(d, "main"));
    write(join(d, "wt/.env"), "A=2\n");
    await same([".env"], join(d, "wt"), join(d, "main"));
    const REL = "desktop-tauri/src-tauri/binaries";
    const sidecars = { server: "S".repeat(4096), bridge: "P".repeat(2048) };
    const cases: { both: Record<string, string>; extra: Record<string, string>; link?: boolean }[] = [
      { both: sidecars, extra: {} }, { both: sidecars, extra: { webrtc: "mine" } }, { both: sidecars, extra: { bridge: "Q".repeat(2048) } },
      { both: sidecars, extra: { bridge: "short" } }, { both: { ...sidecars, ".env": "A=1\n" }, extra: {} }, { both: sidecars, extra: {}, link: true },
    ];
    for (const c of cases) {
      const base = dir();
      for (const [name, body] of Object.entries(c.both)) for (const side of ["wt", "main"]) write(join(base, side, REL, name), body);
      for (const [name, body] of Object.entries(c.extra)) write(join(base, "wt", REL, name), body);
      if (c.link) symlinkSync("/etc/hosts", join(base, "wt", REL, "link"));
      await same([REL], join(base, "wt"), join(base, "main"));
      await same([REL], join(base, "wt"), null);
    }
    for (const files of [{ "build/out.js": "x", "build/.env": "SECRET=1\n", "node_modules/a/i.js": "x" }, { ".cache/x.sqlite": "db" }, { "node_modules/a/i.js": "x", "build/out.js": "x" }]) {
      const repo = dir();
      spawnSync("git", ["-C", repo, "init", "-q"], { env: gitEnv() });
      write(join(repo, ".gitignore"), "build/\nnode_modules/\n.cache/\n");
      for (const [name, body] of Object.entries(files)) write(join(repo, name), body);
      expect(await driver.call("ownIgnored", { worktree: repo, main: null })).toMatchObject({ result: was("own ignored in a repo") });
    }
  });

  test("the trash by default root, the names, and what lsof's end means", async () => {
    for (const [name, taken] of [["a.txt", ["a.txt", "a 2.txt", "a 3.txt"]], ["LICENSE", ["LICENSE"]]] as const) {
      expect(await driver.call("trashName", { name, taken })).toBe(was("trash name, taken thrice"));
    }
    const theirsDir = dir();
    write(join(theirsDir, "da-cestinare.txt"), "contenuto\n");
    write(join(root, "home/work/da-cestinare.txt"), "contenuto\n");
    const theirs = was("trash by the default root");
    const ours = await driver.call("toTrash", { path: join(root, "home/work/da-cestinare.txt") });
    expect([ours.ok, ours.via]).toEqual([theirs.ok, theirs.via]);
    expect(readFileSync(ours.target, "utf8")).toBe(theirs.content);
    for (const [status, stdout, timedOut] of [[null, "", true], [null, "", false], [0, "p1\n", false], [0, "", false], [1, "", false], [2, "", false]] as const) {
      const bun = was("lsof's end");
      expect(await driver.call("openVerdict", { code: status, timedOut, stdout })).toBe(bun);
    }
  });

  test("saving phase: the hub's own document, boundaries and the cached read", async () => {
    const UNTIL = "2026-12-06T10:30:00+01:00";
    const doc = {
      risparmio: { until: UNTIL }, // allow-non-english: key of the shared budgets.json file
      projects: {
        PoP: { match: ["PoP"], priority: "bassa" }, winfleet: { match: ["-home-dev-Projects-winfleet"], priority: "bassa", label: "Winfleet" },
        jarvis: { match: ["-home-dev--claude-jarvis"], priority: "normale" }, office: { match: ["-home-dev-Projects-office"], priority: "alta" },
        englishTwin: { match: ["english-twin"], priority: "low" },
      },
    };
    const d = dir();
    const file = join(d, "budgets.json");
    const same = async (folder: string, now: number) => {
      const theirs = was("saving cached");
      expect(await driver.call("savingCached", { file, folder, now })).toEqual(theirs);
    };
    const at = Date.parse("2026-12-05T12:00:00+01:00");
    await same("/home/dev/Projects/winfleet", at);
    writeFileSync(file, JSON.stringify(doc));
    for (const folder of ["/home/dev/Projects/winfleet", "/tmp/PoP-demo", "/tmp/english-twin", "/home/dev/Projects/office", "/home/dev/.claude/jarvis", "/home/dev/Projects/other"]) {
      for (const now of [at, Date.parse(UNTIL) - 1, Date.parse(UNTIL), Date.parse(UNTIL) + 1000]) await same(folder, now);
    }
    writeFileSync(file, JSON.stringify({ ...doc, risparmio: { until: "2027-01-01T00:00:00Z" } })); // allow-non-english: key of the shared budgets.json file
    utimesSync(file, (Date.now() + 5000) / 1000, (Date.now() + 5000) / 1000);
    await same("/tmp/PoP-demo", at);
    rmSync(file);
    await same("/tmp/PoP-demo", at);
  });

  test("log buffer: eviction at a tiny cap and a progress bar that never ends", async () => {
    const steps: unknown[][] = [
      ...Array.from({ length: 5 }, (_, i) => ["append", `riga-${i}\n`, 20, false]), ["read", 0], ["append", "a\nb\n", 1000000, false], ["read", 2],
      ...Array.from({ length: 6 }, (_, i) => ["append", `lunga-riga-${i}\n`, 30, false]), ["read", 2], ["read", 999],
      ["append", "x".repeat(100) + "\n", 10, false], ...Array.from({ length: 1000 }, (_, i) => ["append", `\r${i}%`, 32, false]), ["read", 0], ["flush"],
    ];
    const theirs = was("log buffer at a tiny cap");
    expect(await driver.call("logBuffer", { steps })).toEqual(theirs);
  });

  test("keep awake: release at shutdown is idempotent, an unknown system holds nothing", async () => {
    for (const platform of ["darwin", "freebsd"]) {
      const steps: { enabled?: boolean; working?: boolean; release?: boolean }[] = [{ enabled: true, working: true }, { release: true }, { release: true }, { enabled: true, working: true }];
      const theirs = was("keep awake released");
      expect(await driver.call("keepAwake", { platform, steps })).toEqual(theirs);
    }
  });

  test("slow statements of prepare, run and values; a vacuum with nothing to free", async () => {
    const calls = ["run", "run", "values", "get"].map((method, i) => ({ sql: ["CREATE TABLE t (x)", "INSERT INTO t VALUES (?)", "SELECT x FROM t", "SELECT 42"][i]!, method, ms: 300, rows: method === "values" ? 1 : null, end: (i + 1) * 300 }));
    const theirs = was("slow statements of prepare, run and values");
    expect(await driver.call("slowSql", { calls })).toEqual(theirs);
    const [, b] = twins((d) => {
      const db = new Database(join(d, "v.db"));
      db.run("PRAGMA auto_vacuum = INCREMENTAL");
      db.run("CREATE TABLE t (x)");
      db.close();
    });
    for (const load of [0, 0.9, 1.125, 2.5]) {
      const outcome = was("vacuum with nothing to free");
      expect(await driver.call("vacuum", { db: join(b, "v.db"), load, stepMs: 0 })).toEqual({ outcome, logs: [] });
    }
  });

  test("ui state: thirty snapshots keep twenty four; the repair twice and on an empty table", async () => {
    const [a, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.close();
    });
    const rows = (d: string) => new Database(join(d, "u.db")).query("SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key").all();
    const none = { value: {}, pairs: [], renames: [], now: NOW };
    const empty = was("repair of an empty table");
    expect(await driver.call("repair", { db: join(b, "u.db"), ...none })).toEqual(empty.report);
    const snapshot = { openProjectPanes: ["/link/p"], panes: { "project:/link/p": { id: "project:/link/p", projectPath: "/link/p" } }, paneOrder: ["project:/link/p"] };
    const { probe, renames } = was("canonical snapshot, both keys present");
    for (const d of [a, b]) {
      const seed = new Database(join(d, "u.db"));
      seed.run("INSERT INTO ui_state VALUES ('pane-store-v2',?,1,4,'t')", [JSON.stringify(snapshot)]);
      for (const r of renames) for (const key of [r.from, r.to]) seed.run("INSERT INTO ui_state VALUES (?,?,1,2,'t')", [key, key]);
      seed.close();
    }
    const first = was("first repair");
    expect(await driver.call("repair", { db: join(b, "u.db"), value: probe.value, pairs: probe.pairs, renames, now: NOW })).toEqual(first.report);
    expect(rows(b)).toEqual(first.rows);
    const second = was("second repair");
    expect(await driver.call("repair", { db: join(b, "u.db"), ...none })).toEqual(second.report);
    expect(rows(b)).toEqual(second.rows);
    for (let i = 0; i < 30; i++) {
      await driver.call("snapshot", { db: join(b, "u.db"), home: b, now: Date.now() });
      await Bun.sleep(5);
    }
    const kept = (d: string) => readdirSync(join(d, "ui-state-backups"));
    expect(kept(b).length).toBe(was("snapshots kept"));
    expect(kept(b).length).toBe(24);
    expect(kept(b).some((n) => n.endsWith(".tmp"))).toBe(false);
  });

  test("bundle: the state of a broken publish, reachability, siblings and the probe", async () => {
    const HTML = (assets: string[]) => `<!doctype html><html><head>${assets.map((x) => (x.endsWith(".css") ? `<link rel="stylesheet" href="${x}">` : `<script type="module" src="${x}"></script>`)).join("")}</head><body><div id="root"></div></body></html>\n`;
    const code = "export default 1;".repeat(50);
    const fixtures: Record<string, string | Buffer>[] = [
      { "assets/.keep": "" }, { "index.html": "" }, { "index.html": "<!doctype html><html><head>" }, { "index.html": HTML(["/assets/index-bbb.css"]) },
      { "index.html": HTML(["/assets/index-aaa.js", "/assets/index-bbb.css"]), "assets/index-aaa.js": "console.log(1)" },
      { "index-aaa.js": 'import("./lazy-bbb.js")', "lazy-bbb.js": "export default 1", "leftover-ccc.js": "export default 2" },
      { "index-aaa.js": "1", "index-aaa.css": "@font-face{src:url(/assets/inter-ddd.woff2)}", "inter-ddd.woff2": "font" },
      { "a-1.js": 'import("./b-2.js")', "b-2.js": 'import("./a-1.js")' }, { "a-1.js": "1", "sub/b-2.js": "2" },
      { "index-aaa.js": "1", "index-aaa.js.br": "brotli", "index-aaa.js.gz": "gzip", "leftover-ccc.js": "2", "leftover-ccc.js.br": "brotli" },
      { "index-aaa.js": code, "index-aaa.js.br": brotliCompressSync(Buffer.from(code)), "index-aaa.js.gz": gzipSync(Buffer.from(code)) },
      { "index-aaa.js": "export default 1;", "index-aaa.js.br": brotliCompressSync(Buffer.from("export default 2;")) },
      { "orphan-bbb.js.gz": gzipSync(Buffer.from("x")), "index-aaa.js": "export default 1;", "index-aaa.js.gz": "not gzip at all" },
    ];
    for (const files of fixtures) {
      const d = dir();
      for (const [name, body] of Object.entries(files)) write(join(d, name), body);
      expect(await driver.call("missing", { dir: d })).toEqual(was("broken publish: missing"));
      for (const roots of [["/assets/index-aaa.js"], ["assets/index-aaa.js", "assets/index-aaa.css"], ["a-1.js"], []]) {
        expect(await driver.call("unreachable", { dir: d, roots })).toEqual(was("broken publish: unreachable"));
      }
      expect(await driver.call("mismatched", { dir: d })).toEqual(was("broken publish: mismatched"));
    }
    for (const reasons of [[null], [null, "public: index.html"], [null, "public: index.html", "public: index.html", "public: index.html"], [null, "public: index.html", null]]) {
      const steps = reasons.map((r, i) => ({ reason: r, at: 1000 + i * 60_000 }));
      steps.push({ reason: reasons.at(-1)!, at: 1000 + reasons.length * 60_000 + 600_000 });
      const theirs = was("broken publish: probe");
      expect(await driver.call("probe", { repeatMs: 600_000, start: 1000, steps })).toEqual(theirs);
    }
  });
});
