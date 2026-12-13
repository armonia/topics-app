/**
 * @covers SYSTEM-DISK-02
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCleanup, inventoryMedia, planCleanup, readCleanupLog, sha1OfFile, DEFAULT_CLEANUP_RULE, type KeepContext } from "./media-cleanup";

const DAY = 24 * 60 * 60 * 1000;
const rule = { ...DEFAULT_CLEANUP_RULE, enabled: true };
let root: string;
let trashDir: string;

function put(rel: string, body: string, ageDays: number): string {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, body);
  const t = new Date(Date.now() - ageDays * DAY);
  utimesSync(p, t, t);
  return p;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "media-cleanup-"));
  trashDir = mkdtempSync(join(tmpdir(), "media-trash-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(trashDir, { recursive: true, force: true });
});

const fakeTrash = async (p: string) => {
  renameSync(p, join(trashDir, `${Math.random()}`));
  return { ok: true };
};

function ctxOf(person: string[] = [], live: string[] = []): KeepContext {
  return { personPaths: new Set(person), livePaths: new Set(live), uploadDirs: [] };
}

describe("media cleanup on a fake folder", () => {
  test("an old original with a recent copy keeps exactly one copy", async () => {
    const orig = put("f/orig.png", "dup-body", 60);
    const copy = put("f/copy.png", "dup-body", 1);
    const verdicts = await planCleanup(await inventoryMedia(root), ctxOf(), rule, Date.now(), sha1OfFile);
    const gone = verdicts.map((v) => v.path);
    expect(gone).toContain(copy);
    expect(gone).not.toContain(orig);
  });

  test("files inside an active project folder stay", async () => {
    const inProject = put("proj/shot.png", "pj", 90);
    const outside = put("other/shot.png", "ot", 90);
    const ctx = { ...ctxOf(), liveDirs: [join(root, "proj")] };
    const gone = (await planCleanup(await inventoryMedia(root), ctx, rule, Date.now(), sha1OfFile)).map((v) => v.path);
    expect(gone).not.toContain(inProject);
    expect(gone).toContain(outside);
  });

  test("moves to the Trash only what it must, and keeps what a person or a live card owns", async () => {
    const oldProof = put("a/old-proof.png", "p1", 60);
    const fresh = put("a/fresh.png", "p2", 1);
    const oldPerson = put("a/mine.png", "p3", 90);
    const oldLive = put("b/live.png", "p4", 90);
    const oldDeck = put("c/deck.pdf", "p5", 90);
    const oldVideo = put("c/run.webm", "v1", 10);
    const freshVideo = put("c/new.webm", "v2", 0.5);
    const junk = put("d/repo/.git/objects/pack/x", "pack", 1);
    const dupA = put("e/one.png", "same-bytes", 2.5);
    const dupB = put("e/two.png", "same-bytes", 2);
    mkdirSync(join(root, "d/repo/node_modules"), { recursive: true });
    writeFileSync(join(root, "d/repo/node_modules/m.js"), "x");

    const verdicts = await planCleanup(await inventoryMedia(root), ctxOf([oldPerson], [oldLive]), rule, Date.now(), sha1OfFile);
    const byPath = new Map(verdicts.map((v) => [v.path, v.reason]));

    expect(byPath.get(oldProof)).toBe("old-proof");
    expect(byPath.get(oldVideo)).toBe("test-video");
    expect(byPath.get(dupB)).toBe("duplicate");
    expect(byPath.get(join(root, "d/repo/.git"))).toBe("junk-folder");
    expect(byPath.get(join(root, "d/repo/node_modules"))).toBe("junk-folder");
    for (const kept of [fresh, oldPerson, oldLive, oldDeck, freshVideo, dupA]) expect(byPath.has(kept)).toBe(false);

    const logFile = join(trashDir, "log.json");
    const report = await applyCleanup(verdicts, root, logFile, fakeTrash);
    expect(report.failed).toBe(0);
    expect(existsSync(oldProof)).toBe(false);
    expect(existsSync(oldPerson)).toBe(true);
    expect(existsSync(junk)).toBe(false);
    expect(readCleanupLog(logFile).removed[oldProof]).toBeTruthy();
  });

  test("off by default: nothing leaves", async () => {
    put("a/old.png", "p", 400);
    expect(await planCleanup(await inventoryMedia(root), ctxOf(), DEFAULT_CLEANUP_RULE, Date.now())).toEqual([]);
  });

  test("a file inside an uploads folder stays whatever its age", async () => {
    const up = put("up/photo.png", "p", 400);
    const verdicts = await planCleanup(await inventoryMedia(root), { personPaths: new Set(), livePaths: new Set(), uploadDirs: [join(root, "up")] }, rule, Date.now());
    expect(verdicts.find((v) => v.path === up)).toBeUndefined();
  });

  test("a person's file is kept: without the exception the same old file would leave", async () => {
    const mine = put("a/mine.png", "p3", 90);
    const withException = await planCleanup(await inventoryMedia(root), ctxOf([mine]), rule, Date.now());
    const withoutException = await planCleanup(await inventoryMedia(root), ctxOf(), rule, Date.now());
    expect(withException).toEqual([]);
    expect(withoutException.map((v) => v.path)).toEqual([mine]);
  });

  test("never touches anything outside the root", async () => {
    const outside = join(trashDir, "elsewhere.png");
    writeFileSync(outside, "x");
    const r = await applyCleanup([{ path: outside, size: 1, reason: "old-proof" }], root, join(trashDir, "l.json"), fakeTrash);
    expect(r.count).toBe(0);
    expect(existsSync(outside)).toBe(true);
  });
});

describe("keep-set reads fail closed", () => {
  test("a database that cannot be read stops the round instead of an empty keep-set", async () => {
    const { Database } = await import("bun:sqlite");
    const { runMediaCleanup, writeCleanupRule } = await import("../services/media-cleanup-service");
    const paths = { mediaDir: root, uploadsDir: join(root, "up"), dataDir: trashDir };
    writeCleanupRule(paths, { ...rule });
    const old = put("a/mine.png", "p", 400);
    await expect(runMediaCleanup(new Database(":memory:"), paths)).rejects.toThrow();
    expect(existsSync(old)).toBe(true);
  });
});
