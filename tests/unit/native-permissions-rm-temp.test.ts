/**
 * rm of the turn's own temporaries passes in auto-apply (card 75dd2d5d).
 * @covers RT-07
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { join } from "path";
import { decide } from "../../server/providers/native/permissions";
import { underErasableFolder } from "../../server/providers/native/rm-guard-allow";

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

/** @covers RT-14 */
describe("rm under the folders the person listed (card 047a51be)", () => {
  const decideWith = (command: string, deletableFolders: string[] = []) =>
    decide("bash", { command }, "auto-apply", { deletableFolders, cwd: "/data/wt/proj/card" }).allow;
  const folders = ["/srv/offload"];

  test("an empty list refuses every recursive rm outside a worktree, local and over ssh", () => {
    expect(decideWith("ssh host rm -rf /srv/offload/f02")).toBe(false);
    expect(decideWith("rm -rf /srv/offload/f02")).toBe(false);
    expect(decideWith("ssh host rm -rf /var/tmp/f02")).toBe(false);
  });
  test("an empty list refuses every spelling of a recursive or forced rm, over ssh too", () => {
    for (const rm of ["rm -R", "rm --recursive", "rm -v -rf", "rm --force -r", "rm -fR", "rm --force", "rm -v -R"]) {
      expect(decideWith(`ssh host ${rm} /etc`)).toBe(false);
      expect(decideWith(`ssh host ${rm} /srv/offload/f02`)).toBe(false);
      expect(decideWith(`${rm} /etc`)).toBe(false);
    }
  });
  test("flags after the target, abbreviated, quoted or past other options are still recursive", () => {
    for (const cmd of ["rm /etc -rf", "rm /etc -R", "rm --recu /etc", "rm --r /etc", "rm --interactive=never -r /etc", "rm '-rf' /etc", "'rm' -rf /etc", "rm --f /etc", "rm /etc --recursive"]) {
      expect(decideWith(`ssh host ${cmd}`)).toBe(false);
      expect(decideWith(`ssh host ${cmd}`, folders)).toBe(false);
    }
    expect(decideWith("ssh host echo rm -rf")).toBe(true);
  });
  test("a local rm passes strictly under an entry, never on the entry, a sibling or a parent", () => {
    expect(decideWith("rm -rf /srv/offload/f02", folders)).toBe(true);
    expect(decideWith("rm -rf /srv/offload", folders)).toBe(false);
    expect(decideWith("rm -rf /srv/offload2/x", folders)).toBe(false);
    expect(decideWith("rm -rf /srv", folders)).toBe(false);
    expect(decideWith("rm -rf /srv/offload/../etc", folders)).toBe(false);
    expect(decideWith("rm -rf /srv/offload/a /srv/other/b", folders)).toBe(false);
  });
  test("an entry that is the root or not absolute opens nothing", () => {
    expect(decideWith("rm -rf /etc/x", ["/"])).toBe(false);
    expect(decideWith("rm -rf /srv/offload/f02", ["srv/offload"])).toBe(false);
    expect(decideWith("rm -rf /srv/offload/f02", ["/", "srv"])).toBe(false);
    expect(decideWith("rm -rf /srv/offload/f02", ["relative", "/", "/srv/offload"])).toBe(true);
    expect(decideWith("ssh host rm -rf /srv/offload/f02", ["srv/offload", "/"])).toBe(false);
  });
  test("underErasableFolder, directly", () => {
    expect(underErasableFolder("/srv/offload/a", ["/srv/offload"])).toBe(true);
    expect(underErasableFolder("/srv/offload", ["/srv/offload"])).toBe(false);
    expect(underErasableFolder("/srv/offload2/a", ["/srv/offload"])).toBe(false);
    expect(underErasableFolder("/srv/a", ["/"])).toBe(false);
    expect(underErasableFolder("/srv/a", ["srv"])).toBe(false);
    expect(underErasableFolder("/srv/a", ["srv", "/srv"])).toBe(true);
    // A relative entry must not be resolved against this process's cwd.
    expect(underErasableFolder(`${process.cwd()}/srv/a`, ["srv"])).toBe(false);
    expect(underErasableFolder("/srv/a", undefined)).toBe(false);
    expect(underErasableFolder("/srv/a", [])).toBe(false);
  });
  test("the remote command goes through the same parse as a local one", () => {
    for (const cmd of [
      "echo /etc | ssh host xargs rm -rf",
      `ssh host "echo /etc | xargs rm -rf"`,
      "ssh host r''m -rf /etc",
      "ssh host 'r'm -rf /etc",
      "ssh host 'rm' -rf /etc",
      `ssh host "cd /etc && rm -rf ."`,
      "ssh -o StrictHostKeyChecking=no host sudo rm -rf /etc",
      "ssh host bash -c 'rm -rf /etc'",
      "ssh host $(echo rm) -rf /etc",
      "sudo ssh host rm -rf /srv/offload/a",
    ]) {
      expect(decideWith(cmd)).toBe(false);
      expect(decideWith(cmd, folders)).toBe(false);
    }
    expect(decideWith("ssh host ls /srv")).toBe(true);
    expect(decideWith("ssh host rm /srv/offload/a.txt")).toBe(true);
  });
  test("those spellings open only the listed subtree", () => {
    for (const rm of ["rm -R", "rm --recursive", "rm -v -rf", "rm --force -r"]) {
      expect(decideWith(`ssh host ${rm} /etc`, folders)).toBe(false);
    }
  });
  test("an entry opens only its own subtree", () => {
    expect(decideWith("ssh host rm -rf /srv/offload/f02", folders)).toBe(true);
    expect(decideWith("ssh -q host rm -r -- /srv/offload/a /srv/offload/b/c", folders)).toBe(true);
    expect(decideWith("ssh host rm -rf /srv/offload", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /srv/offload2/x", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /srv/offload/../etc", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /srv/offload/a /srv/other/b", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf node_modules", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /", ["/"])).toBe(false);
  });
  test("shell syntax in a remote argument is refused (the four review cases)", () => {
    for (const arg of ["a;reboot", "a>/home/u/x.db", "a|sh", "a&b", "a<b", "a`id`", "a$x", "a$(id)"]) {
      expect(decideWith(`ssh host rm -rf '/srv/offload/${arg}'`, folders)).toBe(false);
    }
    expect(decideWith(`ssh host rm -rf "/srv/offload/a;reboot"`, folders)).toBe(false);
    expect(decideWith(`ssh host rm -rf '/srv/offload/a\nreboot'`, folders)).toBe(false);
  });
  test("unquoted syntax does not slip the remote command through either", () => {
    expect(decideWith("ssh host rm -rf /srv/offload/a;reboot", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /srv/offload/a>/home/u/x.db", folders)).toBe(false);
    expect(decideWith("ssh host rm -rf /srv/offload/a|sh", folders)).toBe(false);
  });
});
