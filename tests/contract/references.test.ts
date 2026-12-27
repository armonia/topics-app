/**
 * A write on a reference that does not exist is refused, by Bun and by the Rust
 * server alike: the black-box side of `tests/integration/route-references.test.ts`.
 *
 * @covers ROUTE-ACCESS-02
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

let target: Target;
let topicId = "";
let sessionKey = "";
let messageId = "";

async function send(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(target.base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed };
}

const write = (path: string, content: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
};

beforeAll(async () => {
  target = await startTarget();
  // One agent with a memory store, for the card that is not there.
  const channels = join(target.home, "Library/Application Support/jarvis-channels");
  write(join(channels, "engine.json"), { agents: { contract: { workspace: join(target.home, "agents/contract") } } });
  write(join(target.home, "agents/contract/memory/MEMORY.md"), "# Memory\n");

  const made = await send("POST", "/api/topics", { name: "references" });
  topicId = made.body.topic?.id ?? made.body.id;
  sessionKey = made.body.topic?.sessionKey ?? made.body.sessionKey;
  const transcript = join(target.home, ".claude/projects/contract/refs.jsonl");
  write(transcript, `${JSON.stringify({ type: "user", uuid: "aaaaaaaa-0000-4000-8000-000000000009", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } })}\n`);
  const imported = await send("POST", "/api/transcripts/import", { provider: "claude-code", path: transcript, sessionKey });
  expect(imported.status).toBe(200);
  const history = await send("GET", `/api/history/${encodeURIComponent(sessionKey)}`);
  messageId = history.body.messages[0].id;
}, 120_000);

afterAll(async () => { await target?.stop(); }, 60_000);

describe("a write on something that does not exist is refused", () => {
  test("a transcript under a chat key that names no chat", async () => {
    const path = join(target.home, ".claude/projects/contract/refs.jsonl");
    expect((await send("POST", "/api/transcripts/import", { provider: "claude-code", path, sessionKey: "topic:ghost" })).status).toBe(404);
  });

  test("a branch index no message has", async () => {
    for (const branchIndex of [999, "x", { a: 1 }]) {
      expect((await send("POST", `/api/messages/${messageId}/switch-branch`, { branchIndex })).status).toBe(404);
    }
    expect((await send("POST", `/api/messages/${messageId}/switch-branch`, { branchIndex: 0 })).status).toBe(200);
  });

  test("a pin of no message of the chat", async () => {
    for (const pinnedMessages of [["ghost"], "ghost", [7]]) {
      const answer = await send("PATCH", `/api/topics/${topicId}`, { pinnedMessages });
      expect(answer).toMatchObject({ status: 400, body: { code: "unknown_message" } });
    }
    expect((await send("PATCH", `/api/topics/${topicId}`, { pinnedMessages: [messageId] })).status).toBe(200);
  });

  test("a handoff for a card that does not exist", async () => {
    expect((await send("POST", "/api/handoffs", { toCard: "ghost", body: "x" })).status).toBe(404);
    expect((await send("GET", "/api/handoffs")).body.handoffs).toEqual([]);
  });

  test("archiving a memory card that is not there", async () => {
    const answer = await send("POST", "/api/memory-stores/agent%3Acontract/cards/ghost.md/archive");
    expect(answer).toMatchObject({ status: 400, body: { error: "unknown card" } });
    expect(existsSync(join(target.home, "agents/contract/memory/ARCHIVE.md"))).toBe(false);
  });

  // A share link needs a licensed relay, which no black-box server here has:
  // `solo/share.rs` pins that one.
  test("sharing a card or a chat that does not exist", async () => {
    const org = await send("POST", "/api/auth/orgs", { name: "Contract" });
    const subjectId = org.body.org?.id ?? org.body.id;
    for (const resourceType of ["task", "topic"]) {
      const grant = await send("POST", "/api/auth/shares", { resourceType, resourceId: "ghost", subjectType: "org", subjectId });
      expect(grant).toMatchObject({ status: 404, body: { error: "unknown_resource" } });
    }
    expect((await send("POST", "/api/auth/shares", { resourceType: "topic", resourceId: topicId, subjectType: "org", subjectId })).status).toBe(200);
  });

  test("`0junk` is not the first checkpoint", async () => {
    expect((await send("POST", `/api/topics/${topicId}/checkpoints`, {})).status).toBe(200);
    for (const index of ["0junk", "+0", "-0", "%200"]) {
      for (const what of ["plan", "rollback"]) {
        const answer = await send("POST", `/api/topics/${topicId}/checkpoints/${index}/${what}`, {});
        expect(answer).toMatchObject({ status: 404, body: { error: "Checkpoint not found" } });
      }
    }
    expect((await send("POST", `/api/topics/${topicId}/checkpoints/0/plan`, {})).status).toBe(200);
  });
});
