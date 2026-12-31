/**
 * A native child is never born looser than the chat that spawned it: the
 * default of the app, or of the child's own project, must not hand an «ask»
 * chat a child that acts on its own. Real spawn, real database, stubbed route.
 *
 * @covers PERMPOL-01, PERSON-SIG-09
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { insertProject, setGlobalPolicy } from "../../tests/helpers/permission-policy-db";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import type { Topic } from "../types";
import { configureNativeSubagents, _resetNativeSubagents, spawnNativeChild } from "./native-subagents";
import { effectivePolicyForTopic, type PermissionPolicy } from "./permission-policy";
import { configureSubagentRuntime } from "./subagent-runtime";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-policy-"));
  initDatabase(resolve(import.meta.dir, "../.."), root);
  insertProject(getDatabase(), { id: "strict", path: "/work/strict", policy: "ask" });
  insertProject(getDatabase(), { id: "loose", path: "/work/loose", policy: "yolo" });
});
afterAll(() => { try { closeDatabase(); } catch { /* not opened */ } rmSync(root, { recursive: true, force: true }); });
afterEach(() => { configureNativeSubagents(null); _resetNativeSubagents(); });

let seq = 0;
/** The policy in force for a child spawned by `parent` into `projectPath`, read from the topic the spawn saved. */
function childPolicy(parent: Partial<Topic>, projectPath: string | null): PermissionPolicy {
  const saved: Topic[] = [];
  configureSubagentRuntime({
    liveChildren: () => [], adoptTranscriptId: () => {}, readLines: async () => null, branchOf: () => null,
    park: () => false, broadcast: () => {}, handler: () => () => {},
  });
  configureNativeSubagents({
    route: async () => new Response("{}", { status: 200 }),
    isBusy: () => false,
    getTopicBySessionKey: (k) => saved.find((t) => t.sessionKey === k) ?? null,
    saveTopic: (t) => { saved.push(t); },
    loadMessages: () => [],
    engineReady: () => true,
    log: () => {},
  });
  const id = `child${++seq}-policy`;
  spawnNativeChild({
    id, parentSessionKey: "topic:parent-policy", name: id, prompt: "work", cwd: "/work", parentTopic: { id: "parent", sessionKey: "topic:parent-policy", ...parent } as Topic,
    projectPath, worktreeId: null, branch: null, model: null, effort: null, agentType: null, instructions: null, tools: null, promptSnippet: "work",
  });
  const child = saved[0]!;
  return effectivePolicyForTopic(getDatabase(), { permission_policy: child.permissionPolicy, project_path: child.projectPath });
}

describe("the permission policy of a native child", () => {
  test("a chat pinned on ask, under a yolo default: the child is ask", () => {
    setGlobalPolicy(getDatabase(), "yolo");
    expect(childPolicy({ permissionPolicy: "ask", autonomyLevel: "ask" }, null)).toBe("ask");
  });

  test("a chat that is ask through its project: a child placed in a yolo project is ask", () => {
    setGlobalPolicy(getDatabase(), "review");
    expect(childPolicy({ projectPath: "/work/strict", autonomyLevel: "auto-apply" }, "/work/loose")).toBe("ask");
  });

  test("a looser chat does not loosen the child: it follows its own project", () => {
    setGlobalPolicy(getDatabase(), "review");
    expect(childPolicy({ permissionPolicy: "yolo", autonomyLevel: "yolo" }, "/work/strict")).toBe("ask");
  });
});
