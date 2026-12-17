/**
 * rm of the turn's own temporaries passes in auto-apply (card 75dd2d5d).
 * @covers RT-07
 */
import { describe, expect, test } from "bun:test";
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

describe("rm of regenerable and configured folders (card d4cc9092)", () => {
  const worktreeRoot = "/data/wt";
  const decideWith = (command: string, deletableFolders: string[] = []) =>
    decide("bash", { command }, "auto-apply", { worktreeRoot, deletableFolders, cwd: "/data/wt/proj/card" }).allow;

  test("allows regenerable folders inside a worktree, with no setting", () => {
    expect(decideWith("rm -rf /data/wt/x/node_modules")).toBe(true);
    expect(decideWith("rm -rf /data/wt/proj/card/.next /data/wt/proj/card/dist")).toBe(true);
    expect(decideWith("rm -rf node_modules")).toBe(true);
  });
  test("allows ssh rm only under a configured prefix", () => {
    expect(decideWith("ssh host rm -rf /srv/offload/f02", ["/srv/offload/"])).toBe(true);
    expect(decideWith("ssh host rm -rf /srv/offload/f02")).toBe(false);
  });
  test("keeps everything else blocked", () => {
    expect(decideWith("rm -r ~/Projects/x", ["/srv/offload/"])).toBe(false);
    expect(decideWith("rm -r /data/wt/x")).toBe(false);
    expect(decideWith("rm -r /data/wt/node_modules")).toBe(false);
    expect(decideWith("rm -r /srv/offload/f02")).toBe(false);
    expect(decideWith("rm -r ../..", ["/srv/offload/"])).toBe(false);
    expect(decideWith("rm -r /srv/offload", ["/srv/offload/"])).toBe(false);
    expect(decideWith("ssh host rm -rf node_modules")).toBe(false);
    expect(decideWith("rm -r /home/u/proj/node_modules")).toBe(false);
  });
});
