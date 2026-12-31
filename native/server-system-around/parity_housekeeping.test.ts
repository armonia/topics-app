/**
 * Area `housekeeping` of the slice, Rust against Bun on the same inputs, errors
 * included. Everything that moves or removes works in folders made here.
 *
 *   cargo build --manifest-path native/server-system-around/Cargo.toml
 *   bun test ./native/server-system-around/parity_housekeeping.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { backupKeepCount, expiredBackupEntries, expiredRestartCopies } from "../../scripts/lib/retention/backup-retention";
import { pruneOldBackups, pruneRestartCopies, purgeTrash } from "../../scripts/lib/retention/backup-prune";
import { expiredLogFiles, logRetentionDays } from "../../scripts/lib/retention/log-retention";
import { expiredMediaFiles, mediaRetentionDays } from "../../scripts/lib/retention/media-retention";
import { fileMtimes } from "../../scripts/lib/retention/file-mtimes";
import { readJsonStateFile } from "../../server/lib/state-file";
import { homeTrashDir, moveToTrash, moveToTrashDir, uniqueTrashName } from "../../scripts/lib/git/trash";
import { inventoryMedia, planCleanup, sha1OfFile } from "../../server/lib/media-cleanup";
import { normalizeRule, runMediaCleanup, writeCleanupRule } from "../../server/services/media-cleanup-service";
import { holdsOpenFile, normalizeTempHygieneRule, runTempHygiene, tempHygieneFolders } from "../../server/services/temp-hygiene-service";
import { findOwnIgnoredFile, firstOwnIgnored, ignoredPaths, isPrecious, DISPOSABLE_IGNORED, ownIgnoredReason } from "../../scripts/lib/git/own-ignored-file";
import { appendToLogBuffer, flushLogBuffer, sliceFromCursor, type LogBuffer } from "../../server/lib/log-cursor";
import { budgetsFile, isConfirmWord, matchProject, readBudgets, resetBudgetsCacheForTests, savingUntil, savingVerdict } from "../../server/lib/saving-phase";
import { runIncrementalVacuum } from "../../server/lib/db-incremental-vacuum";
import { instrumentSlowStatements } from "../../scripts/lib/db/db-slow-log";
import { judgeReplica } from "../../scripts/lib/replica-health";
import { loopLagLine } from "../../server/lib/loop-lag-sampler";
import { stallProfileLine } from "../../server/lib/loop-lag-profile";
import { heapCensusLine, stepsCrossed } from "../../server/lib/heap-census";
import { DEFAULT_WATCHDOG_CONFIG, watchdogTick, type WatchdogState } from "../../scripts/lib/loop-watchdog";
import { bundleBreakageReason, mismatchedPrecompressedSiblings, missingBundleAssets, unreachableAssets } from "../../scripts/lib/bundle/client-bundle";
import { startBundleProbe } from "../../server/lib/bundle-probe";
import { readBundleRev, stampBundleRev } from "../../server/lib/dev-bundle-reload";
import { createKeepAwake, helperCommand } from "../../server/services/keep-awake";
import { repairManifestOrder } from "../../server/services/migrations-manifest-order";
import { snapshotUiStateNow } from "../../server/services/ui-state-backup";
import { repairCanonicalPaneState } from "../../server/services/ui-state-canonical-repair";
import { canonicalPaneSnapshot, projectPanesKeyRenames } from "../../scripts/lib/db/canonical-pane-state";
import { fileChangeDebouncer } from "../../server/file-change-debouncer";
import { startLoopLagSampler } from "../../server/lib/loop-lag-sampler";
import { startHeapCensus } from "../../server/lib/heap-census";
import { getFileTree, invalidateFileTreeCache, setFileTreeWatcher } from "../../server/lib/file-tree-cache";
import { createStaleCache } from "../../server/lib/stale-cache";
import { _setWatcherErrorForTests, fileWatcherLastError, MAX_WATCHERS, unwatchProjectFiles, watchedProjectPaths, watchProjectFiles } from "../../server/file-watcher";
import { startDevBundleReload } from "../../server/lib/dev-bundle-reload";
import { clearReloadDeferred, touchReloadDeferred } from "../../server/lib/reload-deferred";
import { applyCleanup } from "../../server/lib/media-cleanup";
import { startDriver } from "./driver_housekeeping";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-housekeeping-")));
process.env.TZ = "UTC";
const driver = startDriver({ PATH: process.env.PATH, HOME: join(root, "home"), TZ: "UTC" });
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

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
/** Two identical copies of a fixture: one for Bun, one for Rust. */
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
      expect(await driver.call("keepCount", { raw: raw ?? null })).toEqual(backupKeepCount({ TOPICS_BACKUP_KEEP: raw }));
      expect(await driver.call("logDays", { raw: raw ?? null })).toEqual(logRetentionDays({ TOPICS_LOG_RETENTION_DAYS: raw }));
      expect(await driver.call("mediaDays", { raw: raw ?? null })).toEqual(mediaRetentionDays({ TOPICS_MEDIA_RETENTION_DAYS: raw }));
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
      expect(await driver.call("expired", { entries, keep, now: NOW })).toEqual(expiredBackupEntries(entries, keep, NOW));
      expect(await driver.call("expired", { entries, keep, now: NOW, restart: true })).toEqual(expiredRestartCopies(entries, keep, NOW));
      expect(await driver.call("expired", { entries, keep, now: NOW, minAge: 0 })).toEqual(expiredBackupEntries(entries, keep, NOW, 0));
    }
  });

  test("pruning moves the same files to the same trash, or nothing", async () => {
    for (const empty of [false, true]) {
      for (const dry of [false, true]) {
        const [a, b] = twins((home) => {
          for (const day of ["01", "02", "03", "04", "05"]) {
            write(join(home, "db-backups", `topics-pre-abcdef0-202612${day}.db`), empty && day === "05" ? "" : "data");
            write(join(home, "db-backups", `topics-pre-abcdef0-202612${day}.db-shm`));
            write(join(home, "backups", `topics-2026-12-${day}-0100-pre-abcdef0.db.zst`), empty && day === "05" ? "" : "data");
          }
          for (const day of ["20261201", "20261215", "notaday"]) write(join(home, "trash", day, "f"));
          write(join(home, "trash", "20261101"));
        });
        const sorted = (l: string[], base: string) => under(base, l.sort());
        for (const [kind, bun] of [
          ["backups", () => pruneOldBackups(a, {}, NOW, { dryRun: dry })],
          ["restart", () => pruneRestartCopies(join(a, "backups"), a, {}, NOW, { dryRun: dry })],
          ["purge", () => purgeTrash(a, NOW, { dryRun: dry })],
        ] as const) {
          const theirs = bun();
          const ours = await driver.call("prune", { kind, home: b, dir: join(b, "backups"), now: NOW, dry, keep: null });
          expect(sorted(ours, b)).toEqual(sorted(theirs, a));
          expect(tree(b)).toEqual(tree(a));
        }
      }
    }
  });

  test("old logs and media, and the stat of files that vanished", async () => {
    const files = [1, 13, 14, 15, 40].map((d) => ({ id: `f${d}`, mtimeMs: NOW - d * DAY }));
    for (const days of [0, 1, 14, 30]) {
      expect(await driver.call("expiredFiles", { files, now: NOW, days })).toEqual(expiredLogFiles(files, NOW, days));
      expect(await driver.call("expiredFiles", { files, now: NOW, days, media: true })).toEqual(expiredMediaFiles(files, NOW, days));
    }
    const d = dir();
    write(join(d, "a"), "x", 3);
    write(join(d, "file"));
    const paths = [join(d, "a"), join(d, "gone")];
    expect(await driver.call("mtimes", { paths })).toEqual(fileMtimes(paths));
    const bad = [join(d, "file", "below")];
    expect(await failure(() => driver.call("mtimes", { paths: bad }))).toEqual(await failure(() => fileMtimes(bad)));
  });

  test("a state file: read, or moved aside", async () => {
    for (const text of [null, '{"a":1}', "[1]", "42", "null", "{broken", ""]) {
      const [a, b] = twins((d) => text !== null && write(join(d, "s.json"), text));
      const errors = console.error;
      console.error = () => {};
      const theirs = readJsonStateFile(join(a, "s.json"), "test");
      console.error = errors;
      expect(await driver.call("stateFile", { file: join(b, "s.json"), now: Date.now() })).toEqual(theirs);
      const shape = (d: string) => tree(d).map((n) => n.replace(/corrupt-\d+/, "corrupt-<ms>"));
      expect(shape(b)).toEqual(shape(a));
    }
  });
});

describe("trash", () => {
  test("where the trash is and which name is free", async () => {
    for (const platform of ["darwin", "linux"]) {
      for (const home of ["/h", "", null]) {
        for (const xdg of [null, "", "/x"]) {
          const env = { ...(home === null ? {} : { HOME: home }), ...(xdg === null ? {} : { XDG_DATA_HOME: xdg }) };
          expect(await driver.call("trashDir", { platform, home, xdg })).toEqual(homeTrashDir(platform, env));
        }
      }
    }
    for (const [name, taken] of [["a.ts", []], ["a.ts", ["a.ts"]], ["a.ts", ["a.ts", "a 2.ts"]], ["README", ["README"]], [".env", [".env"]]] as const) {
      expect(await driver.call("trashName", { name, taken })).toEqual(uniqueTrashName("/t", name, (p) => (taken as readonly string[]).some((t) => join("/t", t) === p)));
    }
  });

  test("the manual move keeps the content, writes the info, and says when it cannot", async () => {
    for (const xdg of [true, false]) {
      const [a, b] = twins((d) => {
        write(join(d, "p/index.ts"), "one");
        write(join(d, "q/index.ts"), "two");
        write(join(d, "folder/inner/f"), "f");
        write(join(d, "blocked"), "a file where the trash should be");
      });
      for (const path of ["p/index.ts", "q/index.ts", "folder", "missing"]) {
        const theirs = moveToTrashDir(join(a, path), join(a, "trash"), xdg);
        const ours = await driver.call("toTrashDir", { path: join(b, path), root: join(b, "trash"), xdg });
        // The wording of the OS error differs between runtimes; the sentence around it does not.
        const short = (r: any, base: string) => under(base, { ...r, error: r.error?.split(":")[0] });
        expect(short(ours, b)).toEqual(short(theirs, a));
      }
      const theirs = moveToTrashDir(join(a, "p"), join(a, "blocked"), xdg);
      const ours = await driver.call("toTrashDir", { path: join(b, "p"), root: join(b, "blocked"), xdg });
      expect([ours.ok, ours.error.split(":")[0]]).toEqual([theirs.ok, theirs.error!.split(":")[0]]);
      expect(tree(b)).toEqual(tree(a));
      if (xdg) {
        const info = (d: string) => under(d, readFileSync(join(d, "trash/info/index.ts.trashinfo"), "utf8").replace(/DeletionDate=.*/, ""));
        expect(info(b)).toEqual(info(a));
      }
    }
    expect(await driver.call("toTrash", { path: join(root, "nope") })).toEqual(await moveToTrash(join(root, "nope"), { system: false }));
  });
});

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
      const full = normalizeRule(rule);
      const theirs = await planCleanup(entries, { ...ctx, personPaths: new Set(ctx.personPaths), livePaths: new Set(ctx.livePaths) }, full, NOW, async (p) => hashes[p] ?? null);
      expect(await driver.call("planCleanup", { entries, ctx, rule: full, now: NOW, hashes })).toEqual(theirs);
    }
  });

  test("a rule that cannot be used never turns itself on", async () => {
    for (const raw of [null, 3, "x", [], { enabled: "yes" }, { enabled: true, proofDays: 0, videoDays: 4000, dedupe: 0, junkFolders: false }, { proofDays: 2.9, videoDays: "1" }]) {
      expect(await driver.call("normalizeRule", { raw })).toEqual(normalizeRule(raw));
    }
  });

  test("inventory and hash of a real folder", async () => {
    const d = dir();
    write(join(d, "a/b.png"), "bytes", 2);
    write(join(d, ".git/objects/x"), "12345");
    write(join(d, "node_modules/p/i.js"), "123");
    symlinkSync(join(d, "a"), join(d, "link"));
    const sort = (l: any[]) => l.sort((x, y) => x.path.localeCompare(y.path));
    expect(sort(await driver.call("inventory", { root: d }))).toEqual(sort(await inventoryMedia(d)));
    expect(await driver.call("sha1", { path: join(d, "a/b.png") })).toEqual(await sha1OfFile(join(d, "a/b.png")));
    expect(await driver.call("sha1", { path: join(d, "no") })).toEqual(await sha1OfFile(join(d, "no")));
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
    writeCleanupRule({ mediaDir: join(base, "media"), uploadsDir: join(base, "media/uploads"), dataDir: join(base, "data") }, normalizeRule({ enabled: true }));
  }

  test("a round moves only what it must, records it, and a broken database stops it", async () => {
    for (const broken of [false, true]) {
      const [a, b] = twins((d) => fixture(d, broken));
      const paths = (d: string) => ({ mediaDir: join(d, "media"), uploadsDir: join(d, "media/uploads"), dataDir: join(d, "data") });
      const trashed: string[] = [];
      const db = new Database(join(a, "db.sqlite"));
      // Bun's round trashes through the system trash: run its own steps with the manual one.
      const { collectKeepContext, readCleanupRule } = await import("../../server/services/media-cleanup-service");
      const { applyCleanup, readCleanupLog } = await import("../../server/lib/media-cleanup");
      const round = async () => {
        const verdicts = await planCleanup(await inventoryMedia(paths(a).mediaDir), collectKeepContext(db, paths(a)), readCleanupRule(paths(a)), NOW, sha1OfFile);
        return applyCleanup(verdicts, paths(a).mediaDir, join(a, "data/media-cleanup-log.json"), async (p) => (trashed.push(p), moveToTrashDir(p, join(a, "trash"), true)), NOW);
      };
      const args = { ...paths(b), db: join(b, "db.sqlite"), trashRoot: join(b, "trash"), now: NOW };
      if (broken) {
        expect(await failure(() => driver.call("mediaRound", args))).toEqual(await failure(round));
      } else {
        const report = await round();
        const theirs = { report, log: readCleanupLog(join(a, "data/media-cleanup-log.json")) };
        expect(under(b, await driver.call("mediaRound", args))).toEqual(under(a, theirs));
        expect(trashed.length).toBeGreaterThan(0);
      }
      db.close();
      expect(tree(join(b, "media"))).toEqual(tree(join(a, "media")));
    }
    // Off by default: Bun's own entry point answers null and so does ours.
    const d = dir();
    const off = { mediaDir: join(d, "media"), uploadsDir: join(d, "up"), dataDir: join(d, "data") };
    new Database(join(d, "db.sqlite")).close();
    expect(await driver.call("mediaRound", { ...off, db: join(d, "db.sqlite"), trashRoot: join(d, "t"), now: NOW })).toMatchObject({ report: await runMediaCleanup(new Database(join(d, "db.sqlite")), off, NOW) });
  });
});

describe("temp hygiene", () => {
  test("rules, listing and removal of old, prefixed, closed folders", async () => {
    for (const raw of [null, { enabled: true, targets: "x" }, { enabled: true, targets: [{ dir: "rel", prefixes: ["abc"] }, { dir: "/", prefixes: ["abc"] }, { dir: "/tmp/x", prefixes: ["ab"] }, { dir: "/tmp/x", prefixes: ["abc", 3], olderThanDays: 0 }, { dir: "/tmp/x", prefixes: ["abc"], olderThanDays: 9.9 }] }]) {
      expect(await driver.call("tempNormalize", { raw })).toEqual(normalizeTempHygieneRule(raw));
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
      const theirs = runTempHygiene(rule(a, enabled), { now: NOW, isOpen: (p) => p === join(a, "s/run-open") });
      const ours = await driver.call("tempRun", { rule: rule(b, enabled), now: NOW, open: [join(b, "s/run-open")] });
      expect(under(b, ours)).toEqual(under(a, theirs));
      expect(tree(b)).toEqual(tree(a));
    }
    for (const d of [a, b]) write(join(d, "data/temp-hygiene-rule.json"), JSON.stringify(rule(d, true)));
    expect(under(b, (await driver.call<string[]>("tempFolders", { dataDir: join(b, "data"), tmp: tmpdir() })).sort())).toEqual(under(a, tempHygieneFolders(join(a, "data")).sort()));
    expect(await driver.call("tempFolders", { dataDir: join(a, "no"), tmp: join(a, "s") })).toBeArray();
    // A missing lsof reads as open on both sides.
    expect(holdsOpenFile(a, (() => ({ error: new Error("no lsof"), status: null })) as never)).toBe(true);
  });
});

describe("own ignored files", () => {
  test("the patterns and the porcelain parser", async () => {
    const porcelain = " M a\n!! node_modules/\n!! .env\n?? b\n!! build/x.log\n";
    expect(await driver.call("ignoredPaths", { porcelain })).toEqual(ignoredPaths(porcelain));
    for (const path of [".env", "build/.env.local", "dist/a.sqlite-wal", "x/.claude/settings.local.json", "data.db", "node_modules/a", "src/a.ts", "a.log", "x/dist-web/y", "generated/prisma", "coverage", "test-results.json", ".claude-task-summary.md", "k.pem", "mydist/a"]) {
      expect(await driver.call("precious", { path })).toEqual([isPrecious(path), DISPOSABLE_IGNORED.test(path)]);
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
      const theirs = await findOwnIgnoredFile(worktree, withMain);
      expect(await driver.call("ownIgnored", { worktree, main: withMain })).toEqual({ result: theirs, reason: ownIgnoredReason(theirs) });
      return theirs;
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
    expect(await driver.call("ownIgnored", { worktree: join(notRepo, "none"), main: null })).toMatchObject({ result: await findOwnIgnoredFile(join(notRepo, "none"), null) });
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
      expect(await driver.call("firstOwn", { paths, worktree, main })).toEqual(await firstOwnIgnored(paths, worktree, main));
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
    const buf: LogBuffer = { output: [], outputBytes: 0, droppedLines: 0, pendingLine: "" };
    const theirs: unknown[] = [];
    for (const step of steps) {
      if (step[0] === "append") appendToLogBuffer(buf, step[1] as string, step[2] as number, step[3] as boolean);
      else if (step[0] === "flush") flushLogBuffer(buf);
      else theirs.push(sliceFromCursor(buf, step[1] as number));
      theirs.push(structuredClone(buf));
    }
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
        resetBudgetsCacheForTests();
        const read = readBudgets(file);
        expect(await driver.call("saving", { file, folder, now: NOW })).toEqual({ until: savingUntil(read, NOW), verdict: savingVerdict(folder, NOW, file), match: matchProject(folder, read)?.name ?? null });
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
      expect(await driver.call("confirm", { text })).toBe(isConfirmWord(text));
    }
    for (const override of [null, "", "/f.json"]) {
      expect(await driver.call("budgetsFile", { override, home: process.env.HOME })).toBe(budgetsFile({ USAGE_HUB_BUDGETS: override ?? undefined }));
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
      const [a, b] = twins((d) => freed(join(d, "v.db"), c.mode));
      const db = new Database(join(a, "v.db"));
      let calls = 0;
      let clock = 0;
      const logs: string[] = [];
      const outcome = await runIncrementalVacuum({
        db, load: () => c.load, stepPages: c.stepPages, maxPages: c.maxPages, log: (l) => logs.push(l),
        busy: () => (++calls > (c.busyAfter ?? Infinity) ? "a turn" : null),
        clock: () => (clock += c.stepMs ?? 0),
      });
      db.close();
      expect(await driver.call("vacuum", { db: join(b, "v.db"), ...c, stepMs: c.stepMs ?? 0 })).toEqual({ outcome, logs });
    }
  });

  test("slow statement lines, throttled per statement", async () => {
    const calls = [
      { sql: "SELECT  *\n FROM t", method: "all", ms: 100, rows: 3, end: 0 }, { sql: "SELECT  *\n FROM t", method: "all", ms: 300, rows: 3, end: 1000 },
      { sql: "SELECT  *\n FROM t", method: "all", ms: 400, rows: 4, end: 2000 }, { sql: `SELECT ${"x".repeat(300)}`, method: "get", ms: 250.4, rows: null, end: 3000 },
      { sql: "SELECT  *\n FROM t", method: "all", ms: 900, rows: 0, end: 70_000 },
    ];
    const theirs: string[] = [];
    let at = 0;
    let call = calls[0]!;
    let started = false;
    const statement = { all: () => new Array(call.rows ?? 0), get: () => null };
    const fake = { query: () => ({ ...statement }), prepare: () => ({ ...statement }), run: () => null } as never;
    instrumentSlowStatements(fake, { log: (l) => theirs.push(l), now: () => ((started = !started) ? at - call.ms : at) });
    for (call of calls) {
      at = call.end;
      (fake as any).query(call.sql)[call.method]();
    }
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
        expect(await driver.call("replica", { reading })).toEqual(judgeReplica(reading as never));
      }
    }
  });
});

describe("the server's own loop", () => {
  test("stall, profile and census lines", async () => {
    const empty = { footprintMB: null, compressedMB: null, residentMB: null, diskFaults: null, load1: 0, cpuMs: null, runnableMs: null };
    const full = { footprintMB: 564.5, compressedMB: 384, residentMB: 100.4, diskFaults: 900, load1: 11.345, cpuMs: 500, runnableMs: 1500 };
    for (const [lagMs, sample, previous] of [[900, full, empty], [1000, full, empty], [2500.5, empty, empty], [6000, full, { ...full, diskFaults: 100, cpuMs: 100, runnableMs: 200 }], [6000, full, { ...full, cpuMs: 900, runnableMs: 100 }]] as const) {
      const theirs = loopLagLine({ now: new Date(NOW), lagMs, thresholdMs: 1000, sample, previousDiskFaults: previous.diskFaults, previousCpuMs: previous.cpuMs, previousRunnableMs: previous.runnableMs });
      expect(await driver.call("lagLine", { now: NOW, lagMs, thresholdMs: 1000, sample, previous })).toEqual(theirs);
    }
    const f = (name: string | undefined, sourceURL?: string, line?: number) => ({ name, sourceURL, line });
    const traces = [{ frames: [f("a", "/r/x.ts", 3), f("b", "/other.ts", 4294967295), f("a", "/r/x.ts", 3)] }, { frames: [f("", undefined), f("b", "/other.ts", 0)] }, { frames: [] }, { frames: [f("c")] }];
    for (const [t, topN] of [[traces, 6], [traces, 1], [[], 6], [[{ frames: [] }], 6]] as const) {
      expect(await driver.call("profileLine", { traces: t, root: "/r", topN })).toEqual(stallProfileLine(t, { root: "/r", topN }));
    }
    const stats = { heapSize: 500 * 1048576, extraMemorySize: 200.5 * 1048576, objectCount: 12, protectedObjectCount: 3, objectTypeCounts: { Object: 5, string: 9, Array: 5, Map: 1 } };
    for (const footprintMB of [100, 2048.5, 9000]) {
      expect(await driver.call("censusLine", { now: NOW, stepMB: 2048, footprintMB, stats, topTypes: 3 })).toEqual(heapCensusLine({ now: new Date(NOW), stepMB: 2048, footprintMB, stats, topTypes: 3 }));
      expect(await driver.call("stepsCrossed", { footprintMB, done: [2048] })).toEqual(stepsCrossed(footprintMB, new Set([2048])));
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
      let state: WatchdogState = structuredClone(script.state);
      let now = 0;
      let replies: (number | null)[] = [];
      const said: string[] = [];
      const codes: number[] = [];
      for (const tick of script.ticks as { now: number; replies: (number | null)[]; dry?: boolean }[]) {
        now = tick.now;
        replies = [...tick.replies];
        codes.push(await watchdogTick(DEFAULT_WATCHDOG_CONFIG, {
          now: () => now,
          sleep: async (ms) => void (now += ms),
          request: async (method, path) => (said.push(`${method} ${path}`), { status: replies.shift() ?? null, info: "info" }),
          serverPid: () => script.pid,
          pidAlive: () => script.alive,
          kill9: (pid) => said.push(`kill ${pid}`),
          takeSample: async (pid) => `sample-${pid}`,
          forceRestart: async () => (said.push("force"), script.exit),
          alert: async (sample) => void said.push(`alert ${sample ?? "-"}`),
          loadState: () => structuredClone(state),
          saveState: (st) => {
            state = structuredClone(st);
            said.push(`save ${JSON.stringify(st)}`);
          },
          log: (l) => said.push(l),
        }, tick.dry));
      }
      const ours = await driver.call<{ codes: number[]; said: string[] }>("watchdog", script);
      // Key order of a saved state is not part of its meaning.
      const canon = (l: string[]) => l.map((x) => (x.startsWith("save ") ? Object.entries(JSON.parse(x.slice(5))).sort() : x));
      expect({ codes: ours.codes, said: canon(ours.said) }).toEqual({ codes, said: canon(said) });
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
      expect(await driver.call("missing", { dir: d })).toEqual({ missing: missingBundleAssets(d), reason: bundleBreakageReason(d) });
      expect(await driver.call("bundleRev", { dir: d })).toBe(readBundleRev(d));
    }
    for (const [html, rev] of [[page, "r1"], [page, ""], ["<p>", "r2"]] as const) expect(await driver.call("stamp", { html, rev })).toBe(stampBundleRev(html, rev));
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
      expect(await driver.call("unreachable", { dir: a, roots })).toEqual(unreachableAssets(a, roots));
    }
    expect(await driver.call("mismatched", { dir: a })).toEqual(mismatchedPrecompressedSiblings(a));
    expect(await driver.call("mismatched", { dir: join(d, "no") })).toEqual([]);
  });

  test("the alarm is said once, repeated, and taken back", async () => {
    const steps = [null, "x: a", "x: a", "x: b", "x: b", null, "x: c"].map((reason, i) => ({ reason, at: 1000 + i * 400 }));
    let now = 500;
    let reason: string | null = null;
    const lines: string[] = [];
    const probe = startBundleProbe({ publicDir: "/pub", repeatMs: 700, schedule: false, verify: () => reason, now: () => now, log: (l) => lines.push(l) });
    const theirs = steps.map((s) => {
      now = s.at;
      reason = s.reason;
      const before = lines.length;
      const state = probe.check();
      return { line: lines[before] ?? null, state: { ...state } };
    });
    // Bun checks once when it starts; ours is asked by its owner.
    expect(await driver.call("probe", { repeatMs: 700, start: 500, steps: [{ reason: null, at: 500 }, ...steps] })).toEqual([expect.anything(), ...theirs]);
  });
});

describe("keep awake, manifest, ui state, debounce", () => {
  test("the helper of each system and when it is held", async () => {
    for (const platform of ["darwin", "linux", "win32", "freebsd"]) {
      expect(await driver.call("helper", { platform, pid: 7 })).toEqual(helperCommand(platform as NodeJS.Platform, 7));
    }
    const steps = [
      { enabled: false, working: true }, { enabled: true, working: false }, { enabled: true, working: true }, { enabled: true, working: true },
      { enabled: true, working: true, die: true }, { enabled: true, working: null }, { enabled: true, dueSoon: true, working: false }, { enabled: false, working: true },
    ];
    let step: (typeof steps)[number] = steps[0]!;
    let started = 0;
    let exit: (() => void) | null = null;
    const lines: string[] = [];
    const awake = createKeepAwake({
      platform: "linux", serverPid: 7, enabled: () => step.enabled, dueSoon: () => !!step.dueSoon,
      working: async () => { if (step.working === null) throw new Error("boom"); return step.working; },
      start: () => (started++, { kill: () => true, on: () => {}, once: (_: string, cb: () => void) => (exit = cb) }) as never,
      log: (l) => lines.push(l),
    });
    const theirs = [];
    for (step of steps) {
      if (step.die) (exit as (() => void) | null)?.();
      const before = lines.length;
      await awake.tick();
      theirs.push({ line: lines[before] ?? null, held: awake.held(), started });
    }
    expect(await driver.call("keepAwake", { steps })).toEqual(theirs);
  });

  test("a hand-merged manifest is reordered, or put back", async () => {
    const ordered = 'import a from "./1-a.sql";\nimport b from "./2-b.sql";\n';
    for (const manifest of [ordered, "10-z.sql 9-a.sql", "2-b.sql 2-a.sql", "001-x.sql 2-y.sql"]) {
      for (const [show, regenerate, commit] of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] as const) {
        const said: string[] = [];
        const { committed } = await repairManifestOrder({
          show: async () => ({ code: show, stdout: manifest }),
          withWorktree: async (run) => run("/scratch/tree"),
          regenerate: async () => (said.push("regenerate"), { code: regenerate, stderr: "  no  " }),
          commit: async () => (said.push("commit"), { code: commit }),
          restore: async () => said.push("restore"),
          log: (l) => said.push(l),
        });
        expect(await driver.call("manifest", { text: manifest, show, regenerate, commit, stderr: "  no  " })).toEqual({ committed, said });
      }
    }
  });

  test("the ui_state snapshot and its retention", async () => {
    const [a, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.run("INSERT INTO ui_state VALUES ('settings','{\"a\":\"è\\n\"}',NULL,3,'t')");
      db.close();
      for (let i = 0; i < 30; i++) write(join(d, "ui-state-backups", `old-${String(i).padStart(2, "0")}.json`), "{}", 60 - i);
    });
    process.env.TOPICS_HOME = a;
    const db = new Database(join(a, "u.db"));
    snapshotUiStateNow(db);
    db.close();
    delete process.env.TOPICS_HOME;
    const ours = await driver.call<{ name: string; text: string }>("snapshot", { db: join(b, "u.db"), home: b, now: Date.now() });
    const newest = readdirSync(join(a, "ui-state-backups")).find((n) => !n.startsWith("old-"))!;
    const stripped = (t: string) => t.replace(/"at":"[^"]+"/, '"at":0');
    expect(stripped(ours.text)).toBe(stripped(readFileSync(join(a, "ui-state-backups", newest), "utf8")));
    expect(ours.name).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.json$/);
    const old = (d: string) => readdirSync(join(d, "ui-state-backups")).filter((n) => n.startsWith("old-")).sort();
    expect(old(b)).toEqual(old(a));
    expect(statSync(join(b, "ui-state-backups", ours.name)).mode & 0o777).toBe(0o600);
  });

  test("the canonical repair asks the owner for the same writes", async () => {
    const canon = (p: string) => p.replace("/link/", "/real/");
    const snapshot = { openProjectPanes: ["/link/p"], panes: { "project:/link/p": { id: "project:/link/p", projectPath: "/link/p" } }, paneOrder: ["project:/link/p"] };
    const probe = canonicalPaneSnapshot(structuredClone(snapshot), canon, NOW);
    const renames = projectPanesKeyRenames(probe.pairs);
    const [a, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.run("INSERT INTO ui_state VALUES ('pane-store-v2',?,1,4,'t')", [JSON.stringify(snapshot)]);
      for (const r of renames) db.run("INSERT INTO ui_state VALUES (?,'{}',1,2,'t')", [r.from]);
      db.close();
    });
    const rows = (d: string) => new Database(join(d, "u.db")).query("SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key").all();
    const db = new Database(join(a, "u.db"));
    const report = repairCanonicalPaneState(db, canon, NOW);
    db.close();
    const ours = await driver.call("repair", { db: join(b, "u.db"), value: probe.value, pairs: probe.pairs, renames, now: NOW });
    expect(ours).toEqual({ renamed: report.renamed, dropped: report.dropped, pairs: report.pairs.length });
    expect(rows(b)).toEqual(rows(a));
  });

  test("the debouncer refreshes at the same instants, with the same generations", async () => {
    for (const events of [[0], [0, 10, 20], [0, 60], [0, 100, 200, 300, 400], [0, 500, 505], [0, 49, 349, 1000], Array.from({ length: 50 }, (_, i) => i * 20), [0, 2, 5], [0, 2000]]) {
      const timers: { at: number; run: () => void; id: number }[] = [];
      let now = 0;
      let ids = 0;
      let generation = 0;
      const fired: [number, number][] = [];
      const d = fileChangeDebouncer((g) => fired.push([now, g]), () => ++generation, 50, 300, {
        setTimeout: (run, delay) => (timers.push({ at: now + delay, run, id: ++ids }), ids),
        clearTimeout: (h) => void timers.splice(timers.findIndex((t) => t.id === h) >>> 0, 1),
      });
      const drain = (until: number) => {
        for (;;) {
          timers.sort((x, y) => x.at - y.at || x.id - y.id);
          if (!timers[0] || timers[0].at > until) return;
          const t = timers.shift()!;
          now = t.at;
          t.run();
        }
      };
      for (const at of events) {
        drain(at);
        now = at;
        d.onChange();
      }
      drain(Infinity);
      expect(await driver.call("debounce", { events })).toEqual(fired);
    }
  });
});

/** Runs `run` with `setInterval` captured, so the test fires the ticks itself. */
function captured(run: () => void): () => void {
  let tick = () => {};
  const original = globalThis.setInterval;
  (globalThis as { setInterval: unknown }).setInterval = (fn: () => void) => ((tick = fn), { unref() {} });
  try {
    run();
  } finally {
    globalThis.setInterval = original;
  }
  return () => tick();
}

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
    let at = 0;
    let current = ticks[0]!;
    const theirs: string[] = [];
    const fire = captured(() => void startLoopLagSampler({
      log: (l) => theirs.push(l), tickMs: 10, thresholdMs: 100, now: () => at,
      sample: () => current.sample, load1: () => current.sample.load1, cpuMs: () => current.sample.cpuMs, profile: () => traces,
    }));
    for (current of ticks) {
      at = current.at;
      fire();
    }
    expect(await driver.call("sampler", { start: 0, tickMs: 10, thresholdMs: 100, root: process.cwd(), ticks })).toEqual(theirs);
    expect(theirs.filter((l) => l.includes("[LAG-PROFILE]")).length).toBeGreaterThan(60);
  });

  test("one census per crossed step, and an unreadable heap", async () => {
    const stats = { heapSize: 1000 * 1048576, extraMemorySize: 500 * 1048576, objectCount: 42, protectedObjectCount: 3, objectTypeCounts: { Object: 10, string: 30, Function: 2 } };
    const ticks = [500, 9000, 9500, null, 17000, 20000].map((footprint, i) => ({ at: NOW + i, footprint, broken: footprint === 17000 }));
    const theirs: string[] = [];
    let current = ticks[0]!;
    const fire = captured(() => void startHeapCensus({
      log: (l) => theirs.push(l),
      now: () => new Date(current.at),
      readFootprintMB: () => current.footprint,
      stats: () => {
        if (current.broken) throw new Error("no heap");
        return stats;
      },
    }));
    for (current of ticks) fire();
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
    let walks = 0;
    const roots = new Set<string>();
    const theirs: unknown[] = [];
    for (const [op, root, a, now, mode] of steps as [string, string, any, number, string?][]) {
      const key = `/parity-tree${root}`;
      roots.add(key);
      if (op === "watch") setFileTreeWatcher(key, a);
      else if (op === "invalidate") invalidateFileTreeCache(key);
      else {
        try {
          const tree = await getFileTree(key, a, async () => {
            walks++;
            // A change arrives while the walk runs, not before it is registered.
            await Bun.sleep(0);
            if (mode === "invalidated") invalidateFileTreeCache(key);
            if (mode === "fail") throw new Error("unreadable");
            return [{ name: String(walks), type: "file", path: key }];
          }, () => now);
          theirs.push([Number(tree[0]!.name), walks]);
        } catch {
          theirs.push(["unreadable", walks]);
        }
      }
    }
    for (const key of roots) {
      invalidateFileTreeCache(key);
      setFileTreeWatcher(key, false);
    }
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
      let clock = 0;
      let loads = 0;
      const source = new Map<string, { mode: string; delay: number }>();
      const cache = createStaleCache<string, string>({
        ...s.options,
        fallback: s.options.fallback === undefined ? undefined : () => s.options.fallback!,
        now: () => clock,
        load: async (key) => {
          const { mode, delay } = source.get(key) ?? { mode: "ok", delay: 0 };
          const n = ++loads;
          await Bun.sleep(delay);
          if (mode === "fail") throw new Error("x");
          return `${key}#${n}`;
        },
      });
      const read = (key: string) => cache.get(key).catch((e: Error) => ({ error: e.message }));
      const theirs: unknown[] = [];
      for (const [op, a, b, c] of s.steps as [string, any, any, any][]) {
        if (op === "clock") clock = a;
        else if (op === "source") source.set(a, { mode: b, delay: c });
        else if (op === "sleep") await Bun.sleep(a);
        else if (op === "delete") cache.delete(a);
        else if (op === "loads") theirs.push(loads);
        else if (op === "many") theirs.push(await Promise.all(Array.from({ length: b }, () => read(a))));
        else theirs.push(await read(a));
      }
      expect(await driver.call("stale", { ...s.options, steps: s.steps })).toEqual(theirs);
    });
  }
});

describe("the cases of Bun's own tests: watcher and dev reload", () => {
  /** The same steps on Bun's watcher, with real folders. */
  async function bunWatcher(steps: unknown[][]) {
    const frames: string[] = [];
    const ctx = { broadcastToAll: (m: { type: string; projectPath: string }) => void (m.type === "files:changed" && frames.push(m.projectPath)) } as never;
    const out: unknown[] = [];
    for (const [op, target, a, b] of steps as [string, string, any, string][]) {
      if (op === "watch") watchProjectFiles(target, ctx);
      else if (op === "unwatch") unwatchProjectFiles(target);
      else if (op === "remove") rmSync(target, { recursive: true, force: true });
      else if (op === "setError") _setWatcherErrorForTests(target, a, b);
      else if (op === "lastError") {
        const e = fileWatcherLastError();
        out.push(e && target === "path" ? e.projectPath : e);
      } else if (op === "paths") out.push(watchedProjectPaths());
      else {
        const before = frames.length;
        writeFileSync(target, "x");
        for (let i = 0; i < 100; i++) {
          await Bun.sleep(50);
          if (a && frames.length > before) break;
          if (!a) {
            await Bun.sleep(600);
            break;
          }
        }
        await Bun.sleep(400);
        out.push([...new Set(frames.slice(before))].sort());
      }
    }
    for (const p of watchedProjectPaths()) unwatchProjectFiles(p);
    return out;
  }

  test("the cap, the deleted folder, noise, other apps' data and errors", async () => {
    const [a, b] = [dir(), dir()];
    const script = (base: string) => {
      const p = (name: string) => {
        mkdirSync(join(base, name), { recursive: true });
        return join(base, name);
      };
      const oldest = p("oldest");
      const gone = p("gone");
      const rest = Array.from({ length: MAX_WATCHERS - 2 }, (_, i) => p(`p${i}`));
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
    const theirsScript = script(a);
    const savedHome = process.env.HOME;
    process.env.HOME = theirsScript.home;
    let theirs: unknown[];
    try {
      theirs = await bunWatcher(theirsScript.steps);
    } finally {
      process.env.HOME = savedHome;
    }
    expect(under(b, await driver.call("watcher", script(b)))).toEqual(under(a, theirs));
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
      const [a, b] = twins((d) => {
        write(join(d, "public/index.html"), html("AAA"));
        if (c.flag) write(join(d, "topics-dev.json"), "{}");
      });
      const sent: string[] = [];
      const reload = startDevBundleReload({ publicDir: join(a, "public"), stateDir: a, debounceMs: 200, broadcastToAll: (m: any) => sent.push(`${m.type} ${m.rev}`) });
      let stopped = false;
      const theirs: unknown[] = [{ rev: reload.getRev() }];
      for (const [op, x, y] of c.steps as [string, any, string][]) {
        if (op === "write") writeFileSync(join(a, "public", x), y);
        else if (op === "stop") {
          reload.stop();
          stopped = true;
        } else {
          await Bun.sleep(x);
          theirs.push({ sent: [...sent], rev: stopped ? null : reload.getRev() });
        }
      }
      reload.stop();
      expect(await driver.call("bundleWatch", { publicDir: join(b, "public"), stateDir: b, steps: c.steps })).toEqual(theirs);
    }
    const none = dir();
    expect(await driver.call("bundleWatch", { publicDir: join(none, "no"), stateDir: none, steps: [] })).toEqual([{ rev: null }]);
  }, 30_000);
});

describe("the cases of Bun's own tests: the rest", () => {
  test("the deferral heartbeat: written, taken back, and never fatal", async () => {
    const [a, b] = twins(() => {});
    const content = (d: string) => (existsSync(join(d, "reload-deferred")) ? readFileSync(join(d, "reload-deferred"), "utf8") : null);
    const run = async (op: "touch" | "clear", sub = "") => {
      process.env.TOPICS_HOME = join(a, sub);
      (op === "touch" ? touchReloadDeferred : clearReloadDeferred)();
      delete process.env.TOPICS_HOME;
      await driver.call(`${op}Reload`, { home: join(b, sub) });
    };
    await run("touch");
    expect(Math.abs(Number(content(a)) - Number(content(b)))).toBeLessThan(5000);
    for (const op of ["clear", "clear"] as const) {
      await run(op);
      expect([content(a), content(b)]).toEqual([null, null]);
    }
    await run("touch", "no/such/home");
    expect(tree(b)).toEqual(tree(a));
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
      expect(await driver.call("expired", { entries, keep, now })).toEqual(expiredBackupEntries(entries, keep, now));
      expect(await driver.call("expired", { entries, keep, now, restart: true })).toEqual(expiredRestartCopies(entries, keep, now));
    }
  });

  test("media: one copy of an old original and its recent twin, a person's file, nothing outside", async () => {
    const d = dir();
    write(join(d, "f/orig.png"), "dup-body", 60);
    write(join(d, "f/copy.png"), "dup-body", 1);
    write(join(d, "a/mine.png"), "p3", 90);
    const inventory = await inventoryMedia(d);
    const hashes = Object.fromEntries(await Promise.all(inventory.map(async (e) => [e.path, (await sha1OfFile(e.path))!])));
    for (const personPaths of [[], [join(d, "a/mine.png")]]) {
      const rule = normalizeRule({ enabled: true });
      const ctx = { personPaths, livePaths: [], uploadDirs: [] };
      const theirs = await planCleanup(inventory, { ...ctx, personPaths: new Set(personPaths), livePaths: new Set<string>() }, rule, NOW, async (p) => hashes[p]!);
      expect(await driver.call("planCleanup", { entries: inventory, ctx, rule, now: NOW, hashes })).toEqual(theirs);
    }
    const [a, b] = twins((x) => write(join(x, "trash/elsewhere.png")));
    for (const base of [a, b]) mkdirSync(join(base, "root"), { recursive: true });
    const verdicts = (base: string) => [join(base, "trash/elsewhere.png"), join(base, "root"), join(base, "root/gone.png")].map((path) => ({ path, size: 1, reason: "old-proof" as const }));
    const theirs = await applyCleanup(verdicts(a), join(a, "root"), join(a, "log.json"), async (p) => moveToTrashDir(p, join(a, "bin"), true), NOW);
    expect(await driver.call("applyCleanup", { verdicts: verdicts(b), root: join(b, "root"), logFile: join(b, "log.json"), trashRoot: join(b, "bin"), now: NOW })).toEqual(theirs);
    expect(tree(b)).toEqual(tree(a));
    const unreadable = dir();
    write(join(unreadable, "media/a/mine.png"), "p", 400);
    const paths = { mediaDir: join(unreadable, "media"), uploadsDir: join(unreadable, "up"), dataDir: join(unreadable, "data") };
    writeCleanupRule(paths, normalizeRule({ enabled: true }));
    new Database(join(unreadable, "empty.db")).close();
    expect(await failure(() => driver.call("mediaRound", { ...paths, db: join(unreadable, "empty.db"), trashRoot: join(unreadable, "t"), now: NOW }))).toBe("error");
    expect(await failure(() => runMediaCleanup(new Database(":memory:"), paths))).toBe("error");
    expect(existsSync(join(unreadable, "media/a/mine.png"))).toBe(true);
  });

  test("own ignored files: identical copies, precious names, sidecar folders", async () => {
    const d = dir();
    write(join(d, "wt/.env"), "A=1\n");
    write(join(d, "main/.env"), "A=1\n");
    const same = async (paths: string[], worktree: string, main: string | null) =>
      expect(await driver.call("firstOwn", { paths, worktree, main })).toEqual(await firstOwnIgnored(paths, worktree, main));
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
      expect(await driver.call("ownIgnored", { worktree: repo, main: null })).toMatchObject({ result: await findOwnIgnoredFile(repo, null) });
    }
  });

  test("the trash by default root, the names, and what lsof's end means", async () => {
    for (const [name, taken] of [["a.txt", ["a.txt", "a 2.txt", "a 3.txt"]], ["LICENSE", ["LICENSE"]]] as const) {
      expect(await driver.call("trashName", { name, taken })).toBe(uniqueTrashName("/t", name, (p) => (taken as readonly string[]).some((t) => join("/t", t) === p)));
    }
    const theirsDir = dir();
    write(join(theirsDir, "da-cestinare.txt"), "contenuto\n");
    write(join(root, "home/work/da-cestinare.txt"), "contenuto\n");
    const saved = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = join(theirsDir, "xdg");
    const theirs = await moveToTrash(join(theirsDir, "da-cestinare.txt"), { system: false });
    if (saved === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = saved;
    const ours = await driver.call("toTrash", { path: join(root, "home/work/da-cestinare.txt") });
    expect([ours.ok, ours.via]).toEqual([theirs.ok, theirs.via]);
    expect(readFileSync(ours.target, "utf8")).toBe(readFileSync(theirs.target!, "utf8"));
    for (const [status, stdout, timedOut] of [[null, "", true], [null, "", false], [0, "p1\n", false], [0, "", false], [1, "", false], [2, "", false]] as const) {
      const bun = holdsOpenFile("/x", (() => ({ status, stdout, ...(timedOut ? { error: new Error("ETIMEDOUT") } : {}) })) as never);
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
      const theirs = { until: savingUntil(readBudgets(file), now), verdict: savingVerdict(folder, now, file) };
      expect(await driver.call("savingCached", { file, folder, now })).toEqual(theirs);
    };
    resetBudgetsCacheForTests();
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
    const buf: LogBuffer = { output: [], outputBytes: 0, droppedLines: 0, pendingLine: "" };
    const theirs: unknown[] = [];
    for (const step of steps) {
      if (step[0] === "append") appendToLogBuffer(buf, step[1] as string, step[2] as number, step[3] as boolean);
      else if (step[0] === "flush") flushLogBuffer(buf);
      else theirs.push(sliceFromCursor(buf, step[1] as number));
      theirs.push(structuredClone(buf));
    }
    expect(await driver.call("logBuffer", { steps })).toEqual(theirs);
  });

  test("keep awake: release at shutdown is idempotent, an unknown system holds nothing", async () => {
    for (const platform of ["darwin", "freebsd"]) {
      const steps: { enabled?: boolean; working?: boolean; release?: boolean }[] = [{ enabled: true, working: true }, { release: true }, { release: true }, { enabled: true, working: true }];
      let step = steps[0]!;
      let started = 0;
      const lines: string[] = [];
      const awake = createKeepAwake({
        platform: platform as NodeJS.Platform, serverPid: 7, enabled: () => !!step.enabled, working: async () => !!step.working,
        start: () => (started++, { kill: () => true, on: () => {}, once: () => {} }) as never,
        log: (l) => lines.push(l),
      });
      const theirs = [];
      for (step of steps) {
        const before = lines.length;
        if (step.release) awake.release();
        else await awake.tick();
        theirs.push({ line: lines[before] ?? null, held: awake.held(), started });
      }
      expect(await driver.call("keepAwake", { platform, steps })).toEqual(theirs);
    }
  });

  test("slow statements of prepare, run and values; a vacuum with nothing to free", async () => {
    const calls = ["run", "run", "values", "get"].map((method, i) => ({ sql: ["CREATE TABLE t (x)", "INSERT INTO t VALUES (?)", "SELECT x FROM t", "SELECT 42"][i]!, method, ms: 300, rows: method === "values" ? 1 : null, end: (i + 1) * 300 }));
    const theirs: string[] = [];
    let call = calls[0]!;
    let started = false;
    const statement = { run: () => null, values: () => [1], get: () => null };
    const fake = { query: () => statement, prepare: () => ({ ...statement }), run: () => null } as never;
    instrumentSlowStatements(fake, { log: (l) => theirs.push(l), now: () => ((started = !started) ? call.end - call.ms : call.end) });
    for (call of calls) {
      if (call.method === "run" && call.sql.startsWith("CREATE")) (fake as any).run(call.sql);
      else (fake as any).prepare(call.sql)[call.method]();
    }
    expect(await driver.call("slowSql", { calls })).toEqual(theirs);
    const [a, b] = twins((d) => {
      const db = new Database(join(d, "v.db"));
      db.run("PRAGMA auto_vacuum = INCREMENTAL");
      db.run("CREATE TABLE t (x)");
      db.close();
    });
    const db = new Database(join(a, "v.db"));
    for (const load of [0, 0.9, 1.125, 2.5]) {
      const outcome = await runIncrementalVacuum({ db, load: () => load, busy: () => null, log: () => {} });
      expect(await driver.call("vacuum", { db: join(b, "v.db"), load, stepMs: 0 })).toEqual({ outcome, logs: [] });
    }
    db.close();
  });

  test("ui state: thirty snapshots keep twenty four; the repair twice and on an empty table", async () => {
    const [a, b] = twins((d) => {
      const db = new Database(join(d, "u.db"));
      db.run("CREATE TABLE ui_state (key TEXT PRIMARY KEY, value TEXT, payload_version INTEGER, server_seq INTEGER, updated_at TEXT)");
      db.close();
    });
    const rows = (d: string) => new Database(join(d, "u.db")).query("SELECT key, value, payload_version, server_seq FROM ui_state ORDER BY key").all();
    const none = { value: {}, pairs: [], renames: [], now: NOW };
    const db = new Database(join(a, "u.db"));
    const empty = repairCanonicalPaneState(db, (p) => p, NOW);
    expect(await driver.call("repair", { db: join(b, "u.db"), ...none })).toEqual({ renamed: empty.renamed, dropped: empty.dropped, pairs: 0 });
    const canon = (p: string) => p.replace("/link/", "/real/");
    const snapshot = { openProjectPanes: ["/link/p"], panes: { "project:/link/p": { id: "project:/link/p", projectPath: "/link/p" } }, paneOrder: ["project:/link/p"] };
    const probe = canonicalPaneSnapshot(structuredClone(snapshot), canon, NOW);
    const renames = projectPanesKeyRenames(probe.pairs);
    for (const d of [a, b]) {
      const seed = new Database(join(d, "u.db"));
      seed.run("INSERT INTO ui_state VALUES ('pane-store-v2',?,1,4,'t')", [JSON.stringify(snapshot)]);
      for (const r of renames) for (const key of [r.from, r.to]) seed.run("INSERT INTO ui_state VALUES (?,?,1,2,'t')", [key, key]);
      seed.close();
    }
    const first = repairCanonicalPaneState(db, canon, NOW);
    expect(await driver.call("repair", { db: join(b, "u.db"), value: probe.value, pairs: probe.pairs, renames, now: NOW })).toEqual({ renamed: first.renamed, dropped: first.dropped, pairs: first.pairs.length });
    expect(rows(b)).toEqual(rows(a));
    const second = repairCanonicalPaneState(db, canon, NOW);
    expect(await driver.call("repair", { db: join(b, "u.db"), ...none })).toEqual({ renamed: second.renamed, dropped: second.dropped, pairs: second.pairs.length });
    expect(rows(b)).toEqual(rows(a));
    process.env.TOPICS_HOME = a;
    for (let i = 0; i < 30; i++) {
      snapshotUiStateNow(db);
      await driver.call("snapshot", { db: join(b, "u.db"), home: b, now: Date.now() });
      await Bun.sleep(5);
    }
    delete process.env.TOPICS_HOME;
    db.close();
    const kept = (d: string) => readdirSync(join(d, "ui-state-backups"));
    expect(kept(b).length).toBe(kept(a).length);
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
      expect(await driver.call("missing", { dir: d })).toEqual({ missing: missingBundleAssets(d), reason: bundleBreakageReason(d) });
      for (const roots of [["/assets/index-aaa.js"], ["assets/index-aaa.js", "assets/index-aaa.css"], ["a-1.js"], []]) {
        expect(await driver.call("unreachable", { dir: d, roots })).toEqual(unreachableAssets(d, roots));
      }
      expect(await driver.call("mismatched", { dir: d })).toEqual(mismatchedPrecompressedSiblings(d));
    }
    for (const reasons of [[null], [null, "public: index.html"], [null, "public: index.html", "public: index.html", "public: index.html"], [null, "public: index.html", null]]) {
      let reason: string | null = null;
      let now = 1000;
      const lines: string[] = [];
      const probe = startBundleProbe({ publicDir: "/pub", schedule: false, verify: () => reason, now: () => now, log: (l) => lines.push(l) });
      const steps = reasons.map((r, i) => ({ reason: r, at: 1000 + i * 60_000 }));
      steps.push({ reason: reasons.at(-1)!, at: 1000 + reasons.length * 60_000 + 600_000 });
      const theirs = steps.map((s) => {
        reason = s.reason;
        now = s.at;
        const before = lines.length;
        const state = probe.check();
        return { line: lines[before] ?? null, state: { ...state } };
      });
      expect(await driver.call("probe", { repeatMs: 600_000, start: 1000, steps })).toEqual(theirs);
    }
  });
});
