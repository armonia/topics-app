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

const WRITES: readonly RegExp[] = [
  // In-memory topic, later persisted by saveSingleTopic.
  /\b(?:topic|\w+Topic|t|to)(?: as \w+\))?\)?\.(?:projectPath|permissionPolicy|autonomyLevel)\s*=(?!=)/g,
  // Direct SQL.
  /UPDATE\s+topics\s+SET[^`"';]*?\b(?:project_path|permission_policy|autonomy_level)\s*=/g,
  /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+topics\s*\([^)]*\b(?:project_path|permission_policy|autonomy_level)\b/g,
  /UPDATE\s+projects\s+SET[^`"';]*?\b(?:path|permission_policy|archived)\s*=/g,
  // The project store: a new, archived or patched project changes what chats fall back on.
  /\bprojectStore\??\.(?:create|createKeepingPolicies|update|archive|restore|delete)\(/g,
];

/** file -> how many such writes it holds, and why none of them can loosen a chat unsigned. */
const ALLOWED: Record<string, [count: number, why: string]> = {
  "routes/topics-update.ts": [6, "the chat PATCH: effective policy compared before and after, loosening signed"],
  "routes/topics-projects.ts": [3, "bindTopicToProject, the unsigned gateway: keeps the policy the chat had"],
  "routes/chat-move.ts": [2, "the requested target, judged with wideningRefusal before applying"],
  "lib/permission-policy.ts": [1, "writeKeepingPolicies itself: only pins the earlier policy"],
  "lib/native-subagents.ts": [2, "new child chat, pinned by childPolicyPin"],
  "lib/session-control-core.ts": [5, "new chats: new-topic is pinned by childPolicyPin; a detached chat has no pin and follows its default"],
  "lib/session-free-mode.ts": [2, "free mode: reached only after the person approves it (routes/permission.ts)"],
  "routes/topics.ts": [3, "brand new chats (create, imported session): no earlier policy, they follow their project"],
  "utils.ts": [3, "reads the row into memory, writes nothing"],
  "app-context/app-statements.ts": [1, "saveSingleTopic's upsert: persists what the sites above decided"],
  "services/tasks.ts": [1, "card moved to another board, inside writeKeepingPolicies"],
  "services/project-store.ts": [2, "the store's own SQL: its callers are listed here"],
  "services/project-path-resolver.ts": [1, "automatic registration: createKeepingPolicies"],
  "boot/dispatcher.ts": [1, "automatic registration: createKeepingPolicies"],
  "routes/projects.ts": [5, "the person's project routes: wideningRefusal / worldRefusal run before each"],
};

function found(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of new Glob("**/*.ts").scanSync(SERVER)) {
    if (/\.test\.ts$|test-support|\.harness\.ts$|^db\/|-helpers\.ts$/.test(file)) continue;
    const source = readFileSync(join(SERVER, file), "utf8");
    const n = WRITES.reduce((sum, re) => sum + (source.match(re)?.length ?? 0), 0);
    if (n > 0) counts[file] = n;
  }
  return counts;
}

describe("writes that can move an effective permission policy", () => {
  test("every one is listed with its reason", () => {
    expect(found()).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([file, [n]]) => [file, n])));
  });
});
