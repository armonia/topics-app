/**
 * @covers SUBAGENT-43
 * A message to a native child while the machine ceiling is full: answered at
 * once, sent once when a place frees. The route asks the door as the chat route
 * does, so a second wait there would show as a late answer. The Rust server has
 * the same case in `native/server-native-agent/tests/subagent.rs`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import { createTurnCeiling, setSharedTurnCeiling, sharedTurnCeiling, turnCeilingDefaults } from "../services/turn-ceiling";
import type { Topic } from "../types";
import { configureNativeSubagents, sendToNativeChild, _resetNativeSubagents } from "./native-subagents";
import { getSubagent, insertSubagent } from "./subagent-store";
import { holdAtCeiling } from "./turn-ceiling-door";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let tempRoot = "";
const before = sharedTurnCeiling();

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "native-subagents-send-ceiling-"));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);
});

afterAll(() => {
  configureNativeSubagents(null);
  _resetNativeSubagents();
  setSharedTurnCeiling(before);
  try { closeDatabase(); } catch { /* the setup may have failed before opening it */ }
  rmSync(tempRoot, { recursive: true, force: true });
});

test("over the ceiling the send is answered at once, and its turn starts once a place frees", async () => {
  const db = getDatabase();
  const id = "queued-child";
  const sessionKey = `topic:${id}`;
  insertSubagent(db, {
    id, parentSessionKey: "topic:parent", name: "queued child", model: null, agentType: null, effort: null,
    promptSnippet: "p", cwd: tempRoot, branch: null, claudeSessionId: null,
    runtime: "topics", sessionKey, createdAt: new Date().toISOString(),
  });

  let open = ["topic:someone-else"];
  const ceiling = createTurnCeiling(
    { activeSessions: () => open, loadPerCore: () => null },
    { ...turnCeilingDefaults(1, { TOPICS_MAX_ACTIVE_TURNS: "1" }), pollMs: 5 },
  );
  setSharedTurnCeiling(ceiling);
  let requests = 0;
  const topic = { id, sessionKey, archived: false } as Topic;
  configureNativeSubagents({
    route: async (req) => {
      requests += 1;
      await holdAtCeiling({ ceiling, sessionKey, req, internal: true, key: "k", payload: "{}", send: async () => {} });
      return new Response(null, { status: 409 });
    },
    isBusy: () => false,
    getTopicBySessionKey: (key) => (key === sessionKey ? topic : null),
    saveTopic: () => {},
    loadMessages: () => [],
    engineReady: () => true,
    waitPollMs: 5,
  });

  const row = getSubagent(db, id)!;
  const sent = await Promise.race([sendToNativeChild(row, "more"), sleep(2_000).then(() => "no answer" as const)]);
  expect(sent).toMatchObject({ ok: true });
  expect(requests).toBe(0);
  // Sent again by a caller that did not wait: refused, not queued twice.
  expect(await sendToNativeChild(row, "more")).toMatchObject({ ok: false, status: 409 });

  open = [];
  for (let i = 0; i < 400 && requests === 0; i++) await sleep(5);
  await sleep(50);
  expect(requests).toBe(1);
});
