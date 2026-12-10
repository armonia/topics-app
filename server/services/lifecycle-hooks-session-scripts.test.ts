/**
 * The two reference session hooks (`scripts/hooks/`), driven through the real
 * runner and a real `hooks.json`, the way a person enables them.
 * @covers HOOKS-06
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLifecycleHooks, type HookEntry, type LifecycleHookPayload } from "./lifecycle-hooks";

const SCRIPTS = resolve(import.meta.dir, "../../scripts/hooks");
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hooks-session-"));
  file = join(dir, "hooks.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const runner = () => createLifecycleHooks({ file, log: () => {} });
function declare(hooks: HookEntry[]) { writeFileSync(file, JSON.stringify({ hooks })); }
function payload(over: Partial<LifecycleHookPayload>): LifecycleHookPayload {
  return { hook_event_name: "post-tool", session_id: "me", cwd: dir, ...over };
}

describe("delegate-guard as a post-tool hook", () => {
  const entry: HookEntry = { event: "post-tool", tool: "Agent|Task|Workflow", cmd: `bun run ${SCRIPTS}/delegate-guard.ts`, timeoutMs: 15000 };

  test("a generic sub-agent earns the reminder", async () => {
    declare([entry]);
    const out = await runner().run("post-tool", payload({ tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "list files" } }));
    expect(out.ok && out.additionalContext).toContain('"delegate"');
  });

  test("a judgement type, the opt-out and another tool stay silent", async () => {
    declare([entry]);
    const r = runner();
    expect(await r.run("post-tool", payload({ tool_name: "Agent", tool_input: { subagent_type: "verifier" } }))).toEqual({ ok: true });
    expect(await r.run("post-tool", payload({ tool_name: "Agent", tool_input: { prompt: "x [claude]" } }))).toEqual({ ok: true });
    expect(await r.run("post-tool", payload({ tool_name: "bash", tool_input: {} }))).toEqual({ ok: true });
  });

  test("a workflow with no delegate stage is flagged, one with it passes", async () => {
    declare([entry]);
    const r = runner();
    const bad = await r.run("post-tool", payload({ tool_name: "Workflow", tool_input: { script: "agent('a')" } }));
    expect(bad.ok && bad.additionalContext).toContain("workflow");
    expect(await r.run("post-tool", payload({ tool_name: "Workflow", tool_input: { script: "agent('a', {agentType: 'delegate'})" } }))).toEqual({ ok: true });
  });

  test("nothing runs while hooks.json does not declare it", async () => {
    expect(await runner().run("post-tool", payload({ tool_name: "Agent", tool_input: {} }))).toEqual({ ok: true });
  });
});

describe("session-neighbours as a session-start hook", () => {
  function transcript(projects: string, sid: string, cwd: string) {
    mkdirSync(join(projects, "p1"), { recursive: true });
    const line = { type: "user", entrypoint: "cli", cwd, gitBranch: "feat", message: { content: "fix the parser" } };
    writeFileSync(join(projects, "p1", `${sid}.jsonl`), `${JSON.stringify(line)}\n`);
  }
  const cmd = (projects: string) => `NEIGHBOURS_PROJECTS_DIR=${projects} bun run ${SCRIPTS}/session-neighbours.ts`;

  test("another recent session in the same repo is listed", async () => {
    const projects = join(dir, "projects");
    transcript(projects, "other", dir);
    declare([{ event: "session-start", cmd: cmd(projects), timeoutMs: 15000 }]);
    const out = await runner().run("session-start", payload({ hook_event_name: "session-start" }));
    expect(out.ok && out.additionalContext).toContain("fix the parser");
  });

  test("no neighbours, no note", async () => {
    const projects = join(dir, "projects");
    mkdirSync(projects);
    declare([{ event: "session-start", cmd: cmd(projects), timeoutMs: 15000 }]);
    expect(await runner().run("session-start", payload({ hook_event_name: "session-start" }))).toEqual({ ok: true });
  });
});
