/**
 * @covers SUBAGENT-32
 * The chat of a native child that is over leaves the sidebar on its own: once
 * its parent's chat is archived, or once it is past the 24-hour resume window,
 * whatever way its last turn ended. Before the sweep only a completed,
 * unengaged child was archived, and failed or stopped ones stayed for good.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../scripts/lib/db/db";
import type { Topic } from "../types";
import { archiveEndedChildChats, configureNativeSubagents, _resetNativeSubagents } from "./native-subagents";
import { insertSubagent, recordTurnStarted, setSubagentState } from "./subagent-store";

let tempRoot = "";

beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "native-subagents-ended-"));
  initDatabase(resolve(import.meta.dir, "../.."), tempRoot);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* the setup may have failed before opening it */ }
  rmSync(tempRoot, { recursive: true, force: true });
});

afterEach(() => {
  configureNativeSubagents(null);
  _resetNativeSubagents();
  getDatabase().run("DELETE FROM subagents");
  getDatabase().run("DELETE FROM ui_state");
});

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-12-10T12:00:00.000Z");

function topic(sessionKey: string, archived = false): Topic {
  return { id: sessionKey.slice(6), name: "test chat", sessionKey, archived } as Topic;
}

function saveLayout(key: string, value: unknown) {
  getDatabase().run("INSERT OR REPLACE INTO ui_state (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
}

/** A native child of `parent`, ended `hoursAgo` hours before NOW in `state`. */
function endedChild(id: string, parent: string, state: "retired" | "stopped" | "lost" | "running", hoursAgo: number) {
  const db = getDatabase();
  insertSubagent(db, {
    id, parentSessionKey: parent, name: `child ${id}`, model: null, agentType: null, effort: null,
    promptSnippet: "p", cwd: tempRoot, branch: null, claudeSessionId: null,
    runtime: "topics", sessionKey: `topic:${id}`, createdAt: new Date(NOW - 48 * HOUR).toISOString(),
  });
  if (state !== "running") setSubagentState(db, id, state, new Date(NOW - hoursAgo * HOUR).toISOString());
}

function wire(topics: Topic[], busy: (sk: string) => boolean = () => false) {
  const byKey = new Map(topics.map((t) => [t.sessionKey, t]));
  const archived: string[] = [];
  configureNativeSubagents({
    route: async () => new Response(null, { status: 200 }),
    isBusy: busy,
    getTopicBySessionKey: (sk: string) => byKey.get(sk) ?? null,
    saveTopic: () => {},
    loadMessages: () => [],
    engineReady: () => true,
    archive: (t: Topic) => { archived.push(t.sessionKey); byKey.set(t.sessionKey, { ...t, archived: true }); },
  } as never);
  return archived;
}

describe("ended sub-agents leave the sidebar (SUBAGENT-32)", () => {
  test("a failed or stopped child past the 24-hour window is archived, a recent one stays to be read", () => {
    endedChild("old-failed", "topic:parent", "retired", 30);
    endedChild("old-stopped", "topic:parent", "stopped", 30);
    endedChild("recent", "topic:parent", "retired", 2);
    const archived = wire([topic("topic:parent"), topic("topic:old-failed"), topic("topic:old-stopped"), topic("topic:recent")]);

    expect(archiveEndedChildChats(NOW)).toBe(2);
    expect(archived.sort()).toEqual(["topic:old-failed", "topic:old-stopped"]);
  });

  test("an ended child whose parent chat is archived leaves at once, instead of floating as a loose row", () => {
    endedChild("orphan", "topic:gone", "retired", 1);
    const archived = wire([topic("topic:gone", true), topic("topic:orphan")]);

    expect(archiveEndedChildChats(NOW)).toBe(1);
    expect(archived).toEqual(["topic:orphan"]);
  });

  test("a running child is never touched, even under an archived parent", () => {
    endedChild("alive", "topic:gone", "running", 0);
    const archived = wire([topic("topic:gone", true), topic("topic:alive")]);

    expect(archiveEndedChildChats(NOW)).toBe(0);
    expect(archived).toEqual([]);
  });

  test("a second sweep finds nothing left: the archive sticks", () => {
    endedChild("old", "topic:parent", "lost", 30);
    wire([topic("topic:parent"), topic("topic:old")]);
    expect(archiveEndedChildChats(NOW)).toBe(1);
    expect(archiveEndedChildChats(NOW)).toBe(0);
  });

  test("a chat someone is writing in is left alone, past the window or under an archived parent", () => {
    endedChild("old-busy", "topic:parent", "retired", 30);
    endedChild("orphan-busy", "topic:gone", "retired", 1);
    const archived = wire(
      [topic("topic:parent"), topic("topic:gone", true), topic("topic:old-busy"), topic("topic:orphan-busy")],
      () => true,
    );
    expect(archiveEndedChildChats(NOW)).toBe(0);
    expect(archived).toEqual([]);
  });

  test("after a restart, a turn started and never reported keeps the chat: the resume may still send it", () => {
    endedChild("cut", "topic:gone", "retired", 30);
    recordTurnStarted(getDatabase(), "cut", "turn-cut", new Date(NOW - HOUR).toISOString());
    const archived = wire([topic("topic:gone", true), topic("topic:cut")]);
    expect(archiveEndedChildChats(NOW)).toBe(0);
    expect(archived).toEqual([]);
  });

  test("a turn never reported that started more than a day ago does not pin the chat for good", () => {
    endedChild("stale-cut", "topic:parent", "stopped", 30);
    recordTurnStarted(getDatabase(), "stale-cut", "turn-old", new Date(NOW - 31 * HOUR).toISOString());
    const archived = wire([topic("topic:parent"), topic("topic:stale-cut")]);
    expect(archiveEndedChildChats(NOW)).toBe(1);
    expect(archived).toEqual(["topic:stale-cut"]);
  });

  test.each([
    ["the app's pane store", "pane-store-v2", (id: string) => ({ panes: { [id]: { id, type: "chat", topicId: id } } })],
    ["a project window", "topics-project-panes-abc", (id: string) => ({ nonChatPanes: [], openChatTopicIds: [id] })],
  ])("a chat with a tab open in %s stays, and leaves once the tab is closed", (_where, key, layout) => {
    endedChild("watched", "topic:gone", "retired", 30);
    const archived = wire([topic("topic:gone", true), topic("topic:watched")]);
    saveLayout(key, layout("watched"));

    expect(archiveEndedChildChats(NOW)).toBe(0);
    expect(archived).toEqual([]);

    saveLayout(key, { panes: {}, openChatTopicIds: [], closedStack: [{ id: "watched", pane: { id: "watched", topicId: "watched" } }], tombstones: { watched: NOW } });
    expect(archiveEndedChildChats(NOW)).toBe(1);
    expect(archived).toEqual(["topic:watched"]);
  });
});
