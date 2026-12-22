/**
 * The native runtime gets the project's folder, not the names of its files.
 * Goes through the real assembler over a folder on disk.
 * @covers CTX-NOLIST-01
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext, Topic } from "../types";
import { adaptEnvelope } from "./adapt";
import { assembleTopicContext } from "./assemble";

let dir: string;

function sentBy(providerName: string): string {
  const topic = { id: "t1", name: "Chat", sessionKey: "topic:t1", projectPath: dir } as unknown as Topic;
  const ctx = {
    BASE_DIR: dir,
    STATE_DIR: dir,
    APP_DATA_DIR: join(dir, "app-data"),
    getTopicBySessionKey: (sk: string) => (sk === topic.sessionKey ? topic : null),
    loadLocalMessages: () => [],
    loadTopics: () => ({ topics: { [topic.id]: topic } }),
    resolveTopicCwd: () => dir,
    db: new Database(":memory:"),
  } as unknown as AppContext;
  return adaptEnvelope(
    assembleTopicContext(ctx, { sessionKey: "topic:t1", providerName, providerStrategy: "inline-system" }),
  ).userContent;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "no-listing-"));
  writeFileSync(join(dir, "main.db-wal"), "x");
});
afterAll(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* scratch */ } });

describe("the project's file listing", () => {
  it("does not reach the native runtime, which still learns the folder", () => {
    const sent = sentBy("topics");
    expect(sent).toContain(dir);
    expect(sent).not.toContain("main.db-wal");
  });

  it("still reaches the other runtimes", () => {
    expect(sentBy("claude-code")).toContain("main.db-wal");
  });
});
