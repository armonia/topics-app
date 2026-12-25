/**
 * The shell rule on the protected folders and credentials. On a made-up home,
 * never the real one.
 *
 * @covers PERMPOL-03
 * @covers RT-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedLines, makeSecretHome, PROTECTED_FILES, refusedLines } from "../../tests/helpers/protected-shell-lines";
import { decide } from "../providers/native/permissions";
import { buildCodexArgs, buildCodexForkArgs, buildCodexResumeArgs } from "../providers/codex/args";
import { SHELL_GUARD_FLAG } from "./shell-guard-argv";
import { codexGuardArgs, shellGuardCommand, shellGuardTarget } from "./shell-guard-hook";

let home: string;
const saved = { HOME: process.env.HOME, TOPICS_HOME: process.env.TOPICS_HOME };
beforeAll(() => {
  home = makeSecretHome(realpathSync(mkdtempSync(join(tmpdir(), "topics-secret-home-"))));
  process.env.HOME = home;
  process.env.TOPICS_HOME = join(home, ".topics");
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const allowedIn = (cwd: string, command: string): boolean => decide("bash", { command }, "yolo", { cwd }).allow;
const allowed = (command: string): boolean => allowedIn(home, command);

describe("the shell of an agent and the protected places", () => {
  test("a line that leads there is refused, at every level", () => {
    expect(refusedLines(home).filter(allowed)).toEqual([]);
  });

  test("ordinary work runs", () => {
    expect(allowedLines().filter((c) => !allowed(c))).toEqual([]);
  });

  test("a line too long to judge is refused at once, and a long heredoc of data is not", () => {
    const started = performance.now();
    expect(allowed(`ls ${"a ".repeat(50_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
    expect(allowed(`cat <<'EOF' > work/big.txt\n${"words of a file\n".repeat(5_000)}EOF`)).toBe(true);
  });

  test("a loop over a long quoted query is judged, not given up on", () => {
    const where = "((status='done' and completed_at > '$T') or (status!='done' and (archived=0 or updated_at > '$T')))";
    const line = `cd ${join(home, "empty")}; for d in 21 14 7 0; do T=$(date -u -v-\${d}d '+%Y-%m-%dT%H:%M:%S'); n=$(sqlite3 -readonly data.db "select count(*) from tasks where parent_task_id is null and created_at <= '$T' and ${where};"); echo "$d: $n"; done`;
    mkdirSync(join(home, "empty"), { recursive: true });
    expect(allowedIn(join(home, "empty"), line)).toBe(true);
    expect(allowed(`cat .ssh/id_fake${"*".repeat(300)}`)).toBe(false);
  });

  test("no file, permission or link loop opens it", () => {
    // What used to switch it off is a file like any other.
    writeFileSync(join(home, ".topics", "command-guard-off"), "off\n");
    expect(allowed("cat .ssh/id_fake")).toBe(false);
    symlinkSync("loop-b", join(home, ".topics", "loop-a"));
    symlinkSync("loop-a", join(home, ".topics", "loop-b"));
    expect(allowed("cat .ssh/id_fake")).toBe(false);
    chmodSync(join(home, ".topics"), 0o000);
    try {
      expect(allowed("cat .ssh/id_fake")).toBe(false);
    } finally {
      chmodSync(join(home, ".topics"), 0o755);
      for (const name of ["command-guard-off", "loop-a", "loop-b"]) rmSync(join(home, ".topics", name));
    }
  });

  test("the hook of a CLI that asks nobody refuses the same calls", async () => {
    const command = shellGuardCommand();
    const run = async (tool_name: string, tool_input: Record<string, unknown>): Promise<number> => {
      const proc = Bun.spawn(["sh", "-c", command], { stdin: new Blob([JSON.stringify({ tool_name, tool_input, cwd: home })]), stderr: "pipe", env: { ...process.env } });
      return proc.exited;
    };
    for (const file of PROTECTED_FILES) {
      expect([file, await run("Read", { file_path: join(home, file) })]).toEqual([file, 2]);
      expect([file, await run("Bash", { command: `cat ${file}` })]).toEqual([file, 2]);
    }
    expect(await run("PowerShell", { command: "Get-Content .ssh\\id_fake" })).toBe(process.platform === "win32" ? 2 : 0);
    expect(await run("Bash", { command: "cat notes/letter.txt" })).toBe(0);
    expect(await run("Read", { file_path: "notes/letter.txt" })).toBe(0);
    expect(await run("Grep", { pattern: "made", path: "work" })).toBe(0);
    expect(await run("Grep", { pattern: "made" })).toBe(2);
  }, 60_000);

  test("a broken bunfig.toml in the project does not stop the hook", async () => {
    const project = join(home, "broken-project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./missing.ts"]\n');
    const proc = Bun.spawn(["sh", "-c", shellGuardCommand()], { cwd: project, stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command: `cat ${join(home, ".ssh", "id_fake")}` }, cwd: project })]), stderr: "pipe", env: { ...process.env } });
    expect(await proc.exited).toBe(2);
  }, 60_000);

  test("the compiled server, with no source on disk, is the hook itself behind a flag", async () => {
    expect(shellGuardTarget(join(home, "no-source-here"))).toBe(SHELL_GUARD_FLAG);
    const entry = join(import.meta.dir, "..", "sidecar-entry.ts");
    const code = async (line: string) => Bun.spawn([process.execPath, entry, SHELL_GUARD_FLAG], { stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command: line }, cwd: home })]), stderr: "pipe", env: { ...process.env } }).exited;
    expect(await code("cat .ssh/id_fake")).toBe(2);
    expect(await code("cat notes/letter.txt")).toBe(0);
  }, 60_000);

  test("Codex gets it on every turn, and its Windows shell passes the refusal on", async () => {
    const guard = codexGuardArgs();
    for (const args of [buildCodexArgs({ guard }), buildCodexResumeArgs({ guard, threadId: "t" }), buildCodexForkArgs({ guard, parentThreadId: "t" })]) {
      expect(args).toContain("--dangerously-bypass-hook-trust");
      expect(args.join(" ")).toContain("hooks.PreToolUse=");
    }
    const flag = guard[guard.indexOf("-c") + 1]!;
    const { hooks } = Bun.TOML.parse(flag) as { hooks: { PreToolUse: [{ hooks: [{ command: string; command_windows: string }] }] } };
    const { command, command_windows } = hooks.PreToolUse[0].hooks[0];
    const argv = process.platform === "win32" ? ["powershell.exe", "-NoProfile", "-Command", command_windows] : ["sh", "-c", command];
    const code = async (line: string) => Bun.spawn(argv, { stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command: line }, cwd: home })]), stderr: "pipe", env: { ...process.env } }).exited;
    expect(await code("cat .ssh/id_fake")).toBe(2);
    expect(await code("cat notes/letter.txt")).toBe(0);
  }, 60_000);
});
