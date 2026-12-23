/**
 * The list of where processes work: complete, or null. Never a short list that
 * reads as "nobody is there".
 * @covers WORKTREE-09
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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

describe.skipIf(process.platform === "win32")("Linux: a process of ours whose directory is refused", () => {
  const uid = process.geteuid?.() ?? -1;
  let proc: string;
  beforeEach(() => {
    proc = mkdtempSync(join(tmpdir(), "proc-"));
    put("1", { comm: "systemd", cwd: "/" });
    put("10", { cwd: "/work/a" });
    put("self", { cwd: "/" });
  });
  afterEach(() => rmSync(proc, { recursive: true, force: true }));

  /** `cwd: null` = refused: a plain file, which readlink answers with an error other than "it is gone". */
  function put(pid: string, p: { comm?: string; cwd: string | null; start?: number; ppid?: number; caps?: string }): void {
    const dir = join(proc, pid);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    writeFileSync(join(dir, "comm"), `${p.comm ?? "bun"}\n`);
    writeFileSync(join(dir, "stat"), `${pid} (${p.comm ?? "bun"}) S ${"0 ".repeat(18)}${p.start ?? 500} 0\n`);
    writeFileSync(join(dir, "status"), `State:\tS (sleeping)\nPPid:\t${p.ppid ?? 10}\nCapPrm:\t${p.caps ?? "0000000000000000"}\n`);
    if (p.cwd) symlinkSync(p.cwd, join(dir, "cwd")); else writeFileSync(join(dir, "cwd"), "");
  }
  /** Reads with `between` run at each pause between two looks. */
  const read = (between: (pause: number) => void = () => {}) => {
    let pauses = 0;
    return readProcessCwds({ platform: "linux", proc, uid, pause: async () => between(++pauses) });
  };
  const cwds = (r: Awaited<ReturnType<typeof read>>) => ("unread" in r ? r.unread : r.map((p) => p.cwd).sort());

  test("refused for an instant, then readable: its directory is in the list", async () => {
    put("20", { cwd: null });
    expect(cwds(await read((n) => { if (n === 1) put("20", { cwd: "/work/b" }); }))).toEqual(["/", "/work/a", "/work/b"]);
  });

  test("refused, then ended: nobody", async () => {
    put("20", { cwd: null });
    expect(cwds(await read(() => rmSync(join(proc, "20"), { recursive: true, force: true })))).toEqual(["/", "/work/a"]);
  });

  test("refused at every look: the read is partial and names it", async () => {
    put("20", { comm: "node", cwd: null });
    let pauses = 0;
    expect(cwds(await read((n) => { pauses = n; }))).toBe("node: EINVAL");
    expect(pauses).toBe(2);
  });

  test("pid reused: the new process gets its own looks, and is never dropped unseen", async () => {
    put("20", { cwd: null });
    expect(cwds(await read((n) => { if (n === 2) put("20", { cwd: "/work/new", start: 900 }); }))).toEqual(["/", "/work/a", "/work/new"]);
    put("20", { cwd: null });
    let pauses = 0;
    expect(cwds(await read((n) => { pauses = n; if (n === 2) put("20", { comm: "new", cwd: null, start: 900 }); }))).toBe("new: EINVAL");
    expect(pauses).toBe(4);
    // A new one at every look: nobody can say, so it stays partial.
    expect(cwds(await read((n) => put("20", { comm: "churn", cwd: null, start: 1000 + n })))).toBe("churn: EINVAL");
  });

  // The line GitHub's runner logged: systemd, parent 1, CapPrm=0000000800000000 (CAP_WAKE_ALARM), reader without.
  test("the user's systemd manager is always refused and is not a hole; anything else with its privileges is", async () => {
    const caps = "0000000800000000";
    put("20", { comm: "systemd", cwd: null, ppid: 1, caps });
    expect(cwds(await read())).toEqual(["/", "/work/a"]);
    put("20", { comm: "node", cwd: null, ppid: 1, caps });
    expect(cwds(await read())).toBe("node: EINVAL");
    put("20", { comm: "systemd", cwd: null, ppid: 10, caps });
    expect(cwds(await read())).toBe("systemd: EINVAL");
    // Same privileges as ours: the system had no reason to refuse.
    put("20", { comm: "systemd", cwd: null, ppid: 1 });
    expect(cwds(await read())).toBe("systemd: EINVAL");
  });
});

test.skipIf(process.platform === "win32")("the real machine: this very process is in the list", async () => {
  const all = await readProcessCwds();
  if ("unread" in all) throw new Error(`${all.unread}: ${all.detail}`);
  expect(all.some((p) => p.cwd === realpathSync(process.cwd()))).toBe(true);
}, 60_000);
