/**
 * rm of the turn's own temporaries passes in auto-apply (card 75dd2d5d).
 * @covers RT-07
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { join } from "path";
import { decide } from "../../server/providers/native/permissions";

const run = (command: string) => decide("bash", { command }, "auto-apply").allow;

describe("rm in auto-apply", () => {
  test("allows removing temp dirs", () => {
    expect(run("rm -rf /tmp/work-abc")).toBe(true);
    expect(run("rm -rf /var/folders/xx/T/tmp.123 /tmp/b")).toBe(true);
  });
  test("still blocks everything else", () => {
    expect(run("rm -rf /tmp/../etc")).toBe(false);
    expect(run("rm -rf ~/proj")).toBe(false);
    expect(run("rm -rf /tmp/a; rm -rf /Users/x/y")).toBe(false);
    expect(run("rm -rf /")).toBe(false);
    expect(run("rm -rf $dir")).toBe(false);
    expect(run("rm -rf /tmpfoo/x")).toBe(false);
  });
});

describe("rm of regenerable folders in a worktree (card f6bfeb10)", () => {
  const worktreeRoot = "/data/wt";
  const decideWith = (command: string, root = worktreeRoot, cwd = "/data/wt/proj/card") =>
    decide("bash", { command }, "auto-apply", { worktreeRoot: root, cwd }).allow;

  test("allows regenerable folders inside a worktree copy", () => {
    expect(decideWith("rm -rf /data/wt/x/node_modules")).toBe(true);
    expect(decideWith("rm -rf /data/wt/proj/card/.next /data/wt/proj/card/dist")).toBe(true);
    expect(decideWith("rm -rf node_modules")).toBe(true);
  });
  test("keeps everything else blocked", () => {
    expect(decideWith("rm -r ~/Projects/x")).toBe(false);
    expect(decideWith("rm -r /data/wt/x")).toBe(false);
    expect(decideWith("rm -r /data/wt/node_modules")).toBe(false);
    expect(decideWith("rm -r /srv/offload/f02")).toBe(false);
    expect(decideWith("rm -r ../..")).toBe(false);
    expect(decideWith("ssh host rm -rf /data/wt/x/node_modules")).toBe(false);
    expect(decideWith("rm -r /home/u/proj/node_modules")).toBe(false);
  });
  test("a .. segment never passes, even when the end looks regenerable", () => {
    expect(decideWith("rm -rf /data/wt/x/../../etc/node_modules")).toBe(false);
    expect(decideWith("rm -rf /data/wt/x/../node_modules")).toBe(false);
    expect(decideWith("rm -rf ../node_modules")).toBe(false);
  });
  test("judges the real path: a node_modules link pointing outside the worktrees is refused", () => {
    const base = mkdtempSync(join(process.cwd(), ".rm-regen-"));
    try {
      const root = join(base, "wt");
      const outside = join(base, "precious");
      mkdirSync(join(root, "x"), { recursive: true });
      mkdirSync(outside);
      symlinkSync(outside, join(root, "x", "node_modules"));
      mkdirSync(join(root, "x", "dist"));
      symlinkSync(outside, join(root, "link"));
      const cwd = join(root, "x");
      expect(decideWith(`rm -rf ${root}/x/node_modules/`, root, cwd)).toBe(false);
      expect(decideWith(`rm -rf ${root}/x/node_modules/.`, root, cwd)).toBe(false);
      expect(decideWith(`rm -rf ${root}/link/node_modules`, root, cwd)).toBe(false);
      expect(decideWith(`rm -rf ${root}/x/dist`, root, cwd)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
