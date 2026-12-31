/**
 * A chat stops what it started, also in a later command and after a restart, and
 * archiving it stops the rest. Only fake `sleep` processes owned by this test
 * are signalled.
 *
 * @covers CHAT-NTOOL-11
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { ownedProcesses, recordProcesses, startedOf } from "./chat-processes";
import { executeTool } from "../providers/native/tools";
import { archiveTopicFully } from "../services/archive-topic";
import type { Topic } from "../../shared/types";

const root = resolve(import.meta.dir, "../..");
const data = realpathSync(mkdtempSync(join(tmpdir(), "cp-data-")));
const workspace = realpathSync(mkdtempSync(join(tmpdir(), "cp-ws-")));
const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "cp-other-")));
const spawned: number[] = [];

beforeAll(() => {
  closeDatabase();
  initDatabase(root, data);
});
afterAll(() => {
  for (const pid of spawned) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  closeDatabase();
  for (const dir of [data, workspace, elsewhere]) rmSync(dir, { recursive: true, force: true });
});

const bash = (sessionKey: string, command: string) => executeTool("bash", { command }, { workspace, sessionKey });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 80 && alive(pid); i++) await Bun.sleep(100);
  return !alive(pid);
}

/** A process one command of the chat leaves behind, its cwd outside the workspace. */
async function leave(sessionKey: string, env = ""): Promise<number> {
  const result = await bash(sessionKey, `cd '${elsewhere}' && { ${env} nohup sleep 300 >/dev/null 2>&1 & echo $!; }`);
  const pid = Number(result.content.trim());
  expect(pid).toBeGreaterThan(1);
  spawned.push(pid);
  return pid;
}

const archive = (sessionKey: string) => {
  const topic = { id: sessionKey, sessionKey, archived: false, updatedAt: "" } as unknown as Topic;
  return archiveTopicFully({
    getTopicById: () => topic,
    saveSingleTopic: () => {},
    loadUnread: () => ({}),
    saveUnreadEntries: () => {},
    broadcastToAll: () => {},
    purgeFromUiState: () => ({ ok: true }),
    cancelPendingAsk: () => {},
    announceArchived: () => {},
  }, sessionKey);
};

describe.skipIf(process.platform === "win32")("the processes a chat leaves running", () => {
  test("a later command of the same chat stops it, another chat is refused", async () => {
    const pid = await leave("topic:owner");
    const other = await bash("topic:stranger", `kill ${pid}`);
    expect(other.content).toContain("topics signal guard: refused");
    expect(alive(pid)).toBe(true);
    const own = await bash("topic:owner", `kill ${pid}`);
    expect(own.content).not.toContain("refused");
    expect(await gone(pid)).toBe(true);
  }, 30_000);

  test("a restarted server still knows it", async () => {
    const pid = await leave("topic:restart");
    closeDatabase();
    // Another server process: all it knows is what the database says.
    const script = `
      const { initDatabase } = await import(${JSON.stringify(join(root, "scripts/lib/db/db"))});
      const { executeTool } = await import(${JSON.stringify(join(root, "server/providers/native/tools"))});
      initDatabase(${JSON.stringify(root)}, ${JSON.stringify(data)});
      const r = await executeTool("bash", { command: "kill ${pid}" }, { workspace: ${JSON.stringify(workspace)}, sessionKey: "topic:restart" });
      console.log("RESULT " + JSON.stringify(r.content));
      process.exit(0);`;
    const env = { ...process.env };
    delete env.TOPICS_PROC_CALL;
    const child = Bun.spawn([process.execPath, "-e", script], { env, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(child.stdout).text();
    await child.exited;
    initDatabase(root, data);
    expect(out).toContain("RESULT");
    expect(out).not.toContain("refused");
    expect(await gone(pid)).toBe(true);
  }, 30_000);

  test("a chat stops what its sub-agent left, not the other way round", async () => {
    getDatabase().run(
      "INSERT INTO subagents (id, parent_session_key, session_key, name, cwd, created_at) VALUES ('s1', 'topic:parent', 'topic:child', 'child', ?, datetime('now'))",
      [workspace],
    );
    const parents = await leave("topic:parent");
    const childs = await leave("topic:child");
    expect((await bash("topic:child", `kill ${parents}`)).content).toContain("refused");
    expect((await bash("topic:parent", `kill ${childs}`)).content).not.toContain("refused");
    expect(await gone(childs)).toBe(true);
    expect(alive(parents)).toBe(true);
  }, 30_000);

  test("a reused pid is not the chat's", async () => {
    // It names no chat: only the stale row could tie it to this one.
    const pid = await leave("topic:reused", "env -u TOPICS_SESSION_KEY");
    getDatabase().run("UPDATE chat_processes SET started = 'another' WHERE pid = ?", [pid]);
    expect((await bash("topic:reused", `kill ${pid}`)).content).toContain("refused");
    archive("topic:reused");
    await Bun.sleep(500);
    expect(alive(pid)).toBe(true);
  }, 30_000);

  test("the server and what is above it are nobody's, even when listed", async () => {
    for (const pid of [process.pid, process.ppid]) recordProcesses("topic:server", [{ pid, started: (await startedOf(pid))!, keep: false }]);
    expect(await ownedProcesses("topic:server")).toEqual([]);
  });

  // Where the system hides a program's environment (macOS), only the command's
  // process group says it is the chat's. `env -i` shows the same blindness here.
  test("a program whose environment shows nothing is still the chat's", async () => {
    const pid = await leave("topic:bare", "env -i");
    const service = await leave("topic:bare", "TOPICS_KEEP=1; env -i");
    archive("topic:bare");
    expect(await gone(pid)).toBe(true);
    expect(alive(service)).toBe(true);
  }, 30_000);

  test("archiving the chat stops its processes, not a declared service", async () => {
    const pid = await leave("topic:archived");
    const service = await leave("topic:archived", "TOPICS_KEEP=1");
    archive("topic:archived");
    expect(await gone(pid)).toBe(true);
    expect(alive(service)).toBe(true);
  }, 30_000);

  // The shell of a CLI such as Claude Code: it names the chat and records nothing.
  test("archiving the chat stops a server whose parent died, though nothing recorded it", async () => {
    const serve = "Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') })";
    // A checkout outside the temporary folders: this repository itself.
    const db = getDatabase();
    db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p', 'p', 'p', ?, '', '')", [elsewhere]);
    db.run("INSERT INTO worktrees (id, project_id, name, mode, abs_path, created_at, updated_at) VALUES ('w', 'p', 'w', 'branch', ?, '', '')", [root]);
    db.run("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, worktree_id) VALUES ('wt', 'wt', 'wt', 'topic:wt', '', '', 'w')");

    const start = async (sessionKey: string, { env = {}, cwd = workspace, command = `"$BUN" -e "$SERVE"` } = {}) => {
      // The parent stays alive until it is killed: the server is orphaned by its death, not by a shell ending.
      const parent = Bun.spawn(["/bin/bash", "-c", `${command} >/dev/null 2>&1 & echo $!; wait`], {
        cwd,
        stdout: "pipe",
        env: { ...process.env, ...env, TOPICS_SESSION_KEY: sessionKey, BUN: process.execPath, SERVE: serve },
      });
      spawned.push(parent.pid);
      const { value } = await parent.stdout.getReader().read();
      const pid = Number(new TextDecoder().decode(value).trim());
      expect(pid).toBeGreaterThan(1);
      spawned.push(pid);
      return { parent, pid };
    };
    const orphan = async (sessionKey: string, options?: Parameters<typeof start>[1]) => {
      const started = await start(sessionKey, options);
      started.parent.kill("SIGKILL");
      await started.parent.exited;
      return started.pid;
    };
    const lost = await orphan("topic:cli");
    const kept = await orphan("topic:cli", { env: { TOPICS_KEEP: "1" } });
    const another = await orphan("topic:cli-other");
    const parented = (await start("topic:cli")).pid;
    // Outside a temporary folder, its configuration decides.
    const config = join(workspace, "server.js");
    writeFileSync(config, serve);
    const configured = await orphan("topic:cli", { cwd: "/", command: `"$BUN" '${config}'` });
    // Not test servers: started elsewhere, a shared daemon, an installed app.
    const unrelated = await orphan("topic:cli", { cwd: "/" });
    const daemon = await orphan("topic:cli", { command: "exec -a shared-daemon sleep 300" });
    const app = await orphan("topic:cli", { command: "exec -a /Applications/Demo.app/Contents/MacOS/demo sleep 300" });
    // `exec -a` names the process once it has run.
    await Bun.sleep(200);
    expect(alive(lost)).toBe(true);
    archive("topic:cli");
    expect(await gone(lost)).toBe(true);
    expect(await gone(configured)).toBe(true);
    expect([kept, another, parented, unrelated, daemon, app].map(alive)).toEqual([true, true, true, true, true, true]);

    const inWorktree = await orphan("topic:wt", { cwd: root });
    archive("topic:wt");
    expect(await gone(inWorktree)).toBe(true);
  }, 30_000);
});
