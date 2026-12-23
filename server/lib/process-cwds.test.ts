/**
 * The list of where processes work: complete, or null. Never a short list that
 * reads as "nobody is there".
 * @covers WORKTREE-09
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeLsofName, readProcessCwds } from "./process-cwds";

const LSOF = "p10\ncbun\nfcwd\nn/work/a\np11\ncpython3\nfcwd\nn/work/\\xc3\\xa8 b\\\\c\n";
const PS = "10 501 S\n11 501 S\n12 501 Z\n13 0 Ss\n";

/** The macOS path with canned answers; `ps` answers in order, the last one repeating. */
function mac(lsof: { text: string; exitCode: number | null } | null, ps: string[] = [PS]) {
  let n = 0;
  return readProcessCwds({
    platform: "darwin", uid: 501,
    run: async (argv) => (argv[0]!.endsWith("lsof") ? lsof : { text: ps[Math.min(n++, ps.length - 1)]!, exitCode: 0 }),
  });
}

describe("macOS", () => {
  test("every living process of ours named: the list, whatever lsof's 0 or 1 exit says", async () => {
    for (const exitCode of [0, 1]) {
      expect(await mac({ text: LSOF, exitCode })).toEqual([{ command: "bun", cwd: "/work/a" }, { command: "python3", cwd: "/work/è b\\c" }]);
    }
  });
  test("failed, timed out, empty, or one of ours missing: null", async () => {
    expect(await mac(null)).toHaveProperty("unread");
    expect(await mac({ text: LSOF, exitCode: 2 })).toHaveProperty("unread");
    expect(await mac({ text: "", exitCode: 1 })).toHaveProperty("unread");
    expect(await mac({ text: LSOF, exitCode: 0 }, [`${PS}14 501 S\n`])).toHaveProperty("unread");
    expect(await mac({ text: LSOF, exitCode: 0 }, [""])).toHaveProperty("unread");
  });
  test("a process born or ended during the read does not make it partial", async () => {
    expect(await mac({ text: LSOF, exitCode: 0 }, [`${PS}14 501 S\n`, `${PS}15 501 S\n`])).toHaveLength(2);
  });
});

test("lsof names: escaped bytes and backslashes come back as they are on disk", () => {
  expect(decodeLsofName("/a/\\xc3\\xa8\\\\x41")).toBe("/a/è\\x41");
});

test("Windows cannot say", async () => {
  expect(await readProcessCwds({ platform: "win32" })).toHaveProperty("unread");
});

test.skipIf(process.platform === "win32")("Linux: reads /proc; an ended process is skipped, one of ours that cannot be read makes it null", async () => {
  const proc = mkdtempSync(join(tmpdir(), "proc-"));
  try {
    const add = (pid: string, cwd: string | null) => {
      mkdirSync(join(proc, pid));
      writeFileSync(join(proc, pid, "comm"), "bun\n");
      if (cwd) symlinkSync(cwd, join(proc, pid, "cwd"));
    };
    add("10", "/work/a");
    add("11", null);
    const uid = process.geteuid!();
    expect(await readProcessCwds({ platform: "linux", proc, uid })).toEqual([{ command: "bun", cwd: "/work/a" }]);
    // Not a link: the read fails with something other than "it is gone".
    mkdirSync(join(proc, "12"));
    writeFileSync(join(proc, "12", "cwd"), "");
    expect(await readProcessCwds({ platform: "linux", proc, uid })).toHaveProperty("unread");
    // The same entry owned by somebody else is the system's limit, not a hole.
    expect(await readProcessCwds({ platform: "linux", proc, uid: uid + 1 })).toHaveLength(1);
    expect(await readProcessCwds({ platform: "linux", proc: join(proc, "none"), uid })).toHaveProperty("unread");
  } finally { rmSync(proc, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("the real machine: this very process is in the list", async () => {
  const all = await readProcessCwds();
  if ("unread" in all) throw new Error(`${all.unread}: ${all.detail}`);
  expect(all.some((p) => p.cwd === realpathSync(process.cwd()))).toBe(true);
}, 60_000);
