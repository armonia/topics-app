/**
 * Every place in the server that can move a chat's effective policy, listed.
 * The policy depends on the chat's `permission_policy` / `autonomy_level` /
 * `project_path` and on the policy of the live projects, so a new write of any
 * of them fails here until it goes through the one gate (`wideningRefusal`,
 * `worldRefusal`, `writeKeepingPolicies`, `bindTopicToProject`,
 * `childPolicyPin`) or says why it cannot loosen a chat.
 *
 * @covers PERSON-SIG-09
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const SERVER = join(import.meta.dir, "..", "..", "server");
const SHARED_LIB = join(import.meta.dir, "..", "..", "scripts", "lib");

/** label -> shape of a write. Each label is counted on its own: swapping one store method for another fails. */
const WRITES: Record<string, RegExp> = {
  // Any object, whatever it is called: `topic.x =`, `chat.x =`, `(t as any).x ??=`.
  assign: /\.(?:projectPath|permissionPolicy|autonomyLevel)\s*(?:\?\?|\|\|)?=(?!=)/g,
  // A policy key in an object literal, long or shorthand: `{ ...topic, permissionPolicy }`, `permissionPolicy: x`.
  policyKey: /(?:[{,]|^)[ \t]*(?:permissionPolicy|autonomyLevel)\b[ \t]*(?=[:,}\n])/gm,
  // A spread copy that moves the chat: `saveTopic({ ...fresh, projectPath })`.
  spreadPath: /\.\.\.[\w.!?]+,[^{}]*?\bprojectPath\b\s*(?=[:,}])/g,
  // Direct SQL.
  topicUpdate: /UPDATE\s+topics\s+SET[^`"';]*?\b(?:project_path|permission_policy|autonomy_level)\s*=/g,
  topicInsert: /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+topics\s*\([^)]*\b(?:project_path|permission_policy|autonomy_level)\b/g,
  projectUpdate: /UPDATE\s+projects\s+SET[^`"';]*?\b(?:path|permission_policy|archived)\s*=/g,
  // The project store: a new, archived or patched project changes what chats fall back on.
  create: /\bprojectStore[?!]?\.create\(/g,
  createKeepingPolicies: /\bprojectStore[?!]?\.createKeepingPolicies\(/g,
  update: /\bprojectStore[?!]?\.update\(/g,
  archive: /\bprojectStore[?!]?\.archive\(/g,
  restore: /\bprojectStore[?!]?\.restore\(/g,
  delete: /\bprojectStore[?!]?\.delete\(/g,
};

type Counts = Record<string, number>;

function writesIn(source: string): Counts {
  const counts: Counts = {};
  for (const [label, re] of Object.entries(WRITES)) {
    const n = source.match(re)?.length ?? 0;
    if (n > 0) counts[label] = n;
  }
  return counts;
}

/** file -> the writes it holds, and why none of them can loosen a chat unsigned. */
const ALLOWED: Record<string, [writes: Counts, why: string]> = {
  "routes/topics-update.ts": [{ assign: 6 }, "the chat PATCH: effective policy compared before and after, loosening signed"],
  "routes/topics-projects.ts": [{ assign: 3 }, "bindTopicToProject, the unsigned gateway: keeps the policy the chat had"],
  "routes/chat-move.ts": [{ assign: 2 }, "builds the requested target, judged in lib/chat-move.ts before applying"],
  "lib/chat-move.ts": [{ assign: 1, spreadPath: 1 }, "the move: refuses a loosening project without a verified person, then saves; the assign only fills the undo"],
  "lib/permission-policy.ts": [{ topicUpdate: 1 }, "writeKeepingPolicies itself: only pins the earlier policy"],
  "lib/native-subagents.ts": [{ assign: 2 }, "new child chat, pinned by childPolicyPin"],
  "lib/session-control-core.ts": [{ assign: 5 }, "new chats: new-topic is pinned by childPolicyPin; a detached chat has no pin and follows its default"],
  "lib/session-free-mode.ts": [{ assign: 2 }, "free mode: reached only after the person approves it (routes/permission.ts)"],
  "routes/permission.ts": [{ policyKey: 1 }, "response body after free mode, writes nothing"],
  "routes/fork.ts": [{ policyKey: 2 }, "new chat copying its parent's level and policy, same project"],
  "schedule/agent-job-topic.ts": [{ policyKey: 2 }, "brand new chat of an agent job: only ever pinned stricter than its folder (agentChatPin)"],
  "routes/topics.ts": [{ assign: 3 }, "brand new chats (create, imported session): no earlier policy, they follow their project"],
  "utils.ts": [{ assign: 3 }, "reads the row into memory, writes nothing"],
  "app-context/app-statements.ts": [{ topicInsert: 1 }, "saveSingleTopic's upsert: persists what the sites above decided"],
  "scripts/lib/db/sidebar-folder-migration.ts": [{ projectUpdate: 1 }, "one-time migration: archives a container project whose directory holds only a README, so no chat or card falls back on it; its children only lose the parent"],
  "services/tasks.ts": [{ topicUpdate: 1 }, "card moved to another board, inside writeKeepingPolicies"],
  "services/project-store.ts": [{ policyKey: 1, projectUpdate: 2 }, "the store's own SQL (its callers are listed here) and the row reader"],
  "services/project-path-resolver.ts": [{ createKeepingPolicies: 1 }, "automatic registration"],
  "boot/dispatcher.ts": [{ createKeepingPolicies: 1, policyKey: 1 }, "automatic registration; the level of a brand new card chat"],
  "routes/projects.ts": [{ assign: 1, create: 1, update: 1, archive: 1, restore: 1, delete: 1 }, "the person's project routes: wideningRefusal / worldRefusal run before each"],
  "mcp/topic-tools.ts": [{ assign: 1 }, "builds a request payload for the gated routes"],
  "lib/session-project-map.ts": [{ assign: 1 }, "read model, writes nothing"],
  "lib/tab-resolver.ts": [{ assign: 7 }, "tab pointers, writes no chat"],
  "routes/terminal-queries.ts": [{ assign: 2 }, "terminal listing, writes no chat"],
  "services/turn-checkpoints.ts": [{ spreadPath: 1 }, "checkpoint record, writes no chat"],
  "usage/project-quota.ts": [{ assign: 1 }, "usage rows, writes no chat"],
  "usage/project-usage.ts": [{ assign: 2 }, "usage rows, writes no chat"],
};

function found(): Record<string, Counts> {
  const all: Record<string, Counts> = {};
  // `scripts/lib` holds modules the server imports, moved there for the tools that share them.
  for (const [root, prefix] of [[SERVER, ""], [SHARED_LIB, "scripts/lib/"]] as const) {
    for (const file of new Glob("**/*.ts").scanSync(root)) {
      if (/\.test\.ts$|test-support|\.harness\.ts$|-helpers\.ts$|^sidebar-folder-restore\.ts$/.test(file) || (!prefix && file.startsWith("db/"))) continue;
      const counts = writesIn(readFileSync(join(root, file), "utf8"));
      if (Object.keys(counts).length > 0) all[prefix + file] = counts;
    }
  }
  return all;
}

describe("writes that can move an effective permission policy", () => {
  test("every one is listed with its reason", () => {
    expect(found()).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, [writes]]) => [file, writes])));
  });

  test.each([
    ["{ ...topic, permissionPolicy }", { policyKey: 1 }],
    ["save({ ...topic, permissionPolicy: next })", { policyKey: 1 }],
    ["save({\n  ...topic,\n  autonomyLevel,\n})", { policyKey: 1 }],
    ["chat.permissionPolicy = next;", { assign: 1 }],
    ["row.autonomyLevel ??= next;", { assign: 1 }],
    ["save({ ...fresh, projectPath: dir })", { spreadPath: 1 }],
    ["ctx.projectStore.create({ name })", { create: 1 }],
    ["projectStore!.createKeepingPolicies({ name })", { createKeepingPolicies: 1 }],
  ] as [string, Counts][])("sees %s", (source, expected) => {
    expect(writesIn(source)).toEqual(expected);
  });
});
