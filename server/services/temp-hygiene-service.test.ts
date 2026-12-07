/**
 * @covers SYSTEM-DISK-03
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdsOpenFile, normalizeTempHygieneRule, runTempHygiene, type TempHygieneRule } from "./temp-hygiene-service";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "hyg-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const age = (p: string, days: number) => { const t = (Date.now() - days * 86_400_000) / 1000; utimesSync(p, t, t); };
function dirWith(name: string, days: number) {
  const d = join(root, name); mkdirSync(d); const f = join(d, "a.txt"); writeFileSync(f, "x".repeat(100)); age(f, days); age(d, days); return d;
}
const rule = (over: Partial<TempHygieneRule> = {}): TempHygieneRule => ({ enabled: true, targets: [{ dir: root, prefixes: ["scratch-"], olderThanDays: 3 }], ...over });

test("removes only old, prefixed, closed directories", () => {
  const old = dirWith("scratch-old", 5);
  const fresh = dirWith("scratch-new", 1);
  const other = dirWith("keep-old", 9);
  const held = dirWith("scratch-held", 9);
  const rep = runTempHygiene(rule(), { isOpen: (p) => p === held });
  expect(rep.removed).toEqual([old]);
  expect(rep.freedBytes).toBe(100);
  expect(rep.skippedOpen).toBe(1);
  expect(existsSync(fresh) && existsSync(other) && existsSync(held)).toBe(true);
});

test("a recent file deep inside keeps the whole directory", () => {
  const d = dirWith("scratch-deep", 9);
  mkdirSync(join(d, "sub")); writeFileSync(join(d, "sub", "new.txt"), "y");
  expect(runTempHygiene(rule(), { isOpen: () => false }).removed).toEqual([]);
});

test("disabled rule and symlinks touch nothing", () => {
  const old = dirWith("scratch-old", 9);
  expect(runTempHygiene(rule({ enabled: false })).removed).toEqual([]);
  const target = dirWith("real", 9);
  symlinkSync(target, join(root, "scratch-link"));
  runTempHygiene(rule(), { isOpen: () => false });
  expect(existsSync(target)).toBe(true);
  expect(existsSync(old)).toBe(false);
});

test("normalize drops unusable targets", () => {
  const r = normalizeTempHygieneRule({ enabled: true, targets: [{ dir: "rel", prefixes: ["abc"] }, { dir: "/x", prefixes: ["a"] }, { dir: "/x", prefixes: ["abc"], olderThanDays: 0 }] });
  expect(r.targets).toEqual([{ dir: "/x", prefixes: ["abc"], olderThanDays: 3 }]);
});

test("an lsof that times out or is missing counts as open", () => {
  const fake = (r: object) => (() => r) as never;
  expect(holdsOpenFile("/x", fake({ status: null, error: new Error("ETIMEDOUT"), stdout: "" }))).toBe(true);
  expect(holdsOpenFile("/x", fake({ status: null, stdout: "" }))).toBe(true);
  expect(holdsOpenFile("/x", fake({ status: 0, stdout: "p1\n" }))).toBe(true);
  expect(holdsOpenFile("/x", fake({ status: 1, stdout: "" }))).toBe(false);
});
