/**
 * A chat deleted forever is told to every window with one frame of its own, and
 * its attachment leaves the disk while the one another chat names stays.
 *
 * @covers CHAT-DELETE-01, RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { startTarget, type Target } from "./target";

let target: Target;
beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

async function ask(method: string, path: string, body?: unknown): Promise<any> {
  const form = body instanceof FormData;
  const res = await fetch(target.base + path, {
    method,
    headers: { origin: target.base, "x-topics-action-origin": "interface", ...(body && !form ? { "content-type": "application/json" } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  expect([path, res.status]).toEqual([path, 200]);
  return res.json();
}

async function upload(name: string): Promise<string> {
  const form = new FormData();
  form.append("file", new File(["contract"], name, { type: "text/plain" }));
  return (await ask("POST", "/api/upload", form)).path;
}

test("every window is told, and only the chat's own file leaves the disk", async () => {
  const [gone, kept] = [await ask("POST", "/api/topics", { name: "Gone" }), await ask("POST", "/api/topics", { name: "Kept" })];
  const [mine, shared] = [await upload("only-of-this-chat.txt"), await upload("of-both-the-chats.txt")];
  await ask("POST", `/api/test/topics/${gone.id}/session-row`, { role: "user", content: `[Attached file: ${mine}]\n[Attached file: ${shared}]` });
  await ask("POST", `/api/test/topics/${kept.id}/session-row`, { role: "user", content: shared });

  const socket = new WebSocket(`${target.wsBase}/ws`);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  const told = new Promise<unknown>((done) => {
    socket.onmessage = (event) => {
      const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
      if (text.includes('"topic:deleted"')) done(JSON.parse(text));
    };
  });
  const { token } = await ask("GET", `/api/topics/${gone.id}/deletion`);
  await ask("GET", `/api/topics/${gone.id}/deletion/files?token=${token}`);
  expect([existsSync(mine), existsSync(shared)]).toEqual([true, true]);
  await ask("POST", `/api/topics/${gone.id}/deletion`, { token });

  expect(await told).toMatchObject({ type: "topic:deleted", topicId: gone.id, sessionKey: gone.sessionKey });
  expect([existsSync(mine), existsSync(shared)]).toEqual([false, true]);
  socket.close();
}, 30_000);
