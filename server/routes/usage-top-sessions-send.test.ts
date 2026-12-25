/**
 * @covers USAGE-29
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AppContext } from "../types";
import { createUsageRouter } from "./usage";

const ID = "aaaa1111-2222";
const savedBin = process.env.TOPICS_CLAUDE_BIN;
afterEach(() => { if (savedBin === undefined) delete process.env.TOPICS_CLAUDE_BIN; else process.env.TOPICS_CLAUDE_BIN = savedBin; });

function fixture(ageMs: number) {
  const root = mkdtempSync(join(tmpdir(), "top-send-"));
  mkdirSync(join(root, "proj"));
  const file = join(root, "proj", `${ID}.jsonl`);
  const at = new Date(Date.now() - ageMs);
  const line = { type: "assistant", timestamp: at.toISOString(), cwd: root, message: { model: "claude-sonnet-4", usage: { output_tokens: 100 } } };
  writeFileSync(file, JSON.stringify(line) + "\n");
  utimesSync(file, at, at);
  return root;
}

function router(role: "owner" | "guest", root: string, chat: { id: string; archived: boolean } | null = null) {
  const ctx = {
    db: { prepare: () => ({ get: () => (chat ? { sessionKey: "k" } : null) }) },
    getTopicBySessionKey: () => chat,
    json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
    requestIdentity: () => ({ role, deviceId: "d1" }),
  } as unknown as AppContext;
  return createUsageRouter(ctx, { topSessionsRoot: root });
}

const call = (r: ReturnType<typeof router>, path: string, init?: RequestInit) =>
  r(new Request(`http://x${path}`, init), new URL(`http://x${path}`), path, init?.method ?? "GET");
const send = (r: ReturnType<typeof router>) =>
  call(r, "/api/usage/top-sessions/send", { method: "POST", body: JSON.stringify({ sessionId: ID, text: "hi" }) });

describe("GET /api/usage/top-sessions", () => {
  const listed = async (chat: { id: string; archived: boolean } | null) => {
    const res = (await call(router("owner", fixture(3_600_000), chat), "/api/usage/top-sessions"))!;
    return ((await res.json()) as { sessions: Array<{ topicId?: string }> }).sessions[0];
  };

  test("a session run by a chat names it, so «Open» has somewhere to go", async () => {
    expect((await listed({ id: "chat-1", archived: false }))?.topicId).toBe("chat-1");
  });

  test("a session of nobody, or of an archived chat, names none", async () => {
    expect((await listed(null))?.topicId).toBeUndefined();
    expect((await listed({ id: "chat-1", archived: true }))?.topicId).toBeUndefined();
  });
});

describe("POST /api/usage/top-sessions/send", () => {
  test("a guest gets 403, the owner gets 200 with a fake binary", async () => {
    process.env.TOPICS_CLAUDE_BIN = "true";
    const root = fixture(3_600_000);
    const guest = router("guest", root);
    expect((await send(guest))!.status).toBe(403);
    const owner = router("owner", root);
    await call(owner, "/api/usage/top-sessions");
    expect((await send(owner))!.status).toBe(200);
  });

  // The CLI reads anything that starts with a dash as one of its options,
  // unless it comes after `--`.
  test("a text that starts with -- reaches the binary as text, after the end of options", async () => {
    const root = fixture(3_600_000);
    const argvFile = join(root, "argv");
    const bin = join(root, "fake-claude");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\0' "$@" > '${argvFile}.tmp'\nmv '${argvFile}.tmp' '${argvFile}'\n`);
    chmodSync(bin, 0o755);
    process.env.TOPICS_CLAUDE_BIN = bin;
    const owner = router("owner", root);
    await call(owner, "/api/usage/top-sessions");
    const text = "--dangerously-skip-permissions";
    const res = await call(owner, "/api/usage/top-sessions/send", { method: "POST", body: JSON.stringify({ sessionId: ID, text }) });
    expect(res!.status).toBe(200);
    for (let i = 0; i < 500 && !existsSync(argvFile); i++) await Bun.sleep(10);
    expect(readFileSync(argvFile, "utf8").split("\0").slice(0, -1)).toEqual(["--resume", ID, "-p", "--", text]);
  });

  test("a session written to in the last minutes is refused with 409", async () => {
    process.env.TOPICS_CLAUDE_BIN = "true";
    const owner = router("owner", fixture(30_000));
    await call(owner, "/api/usage/top-sessions");
    const res = (await send(owner))!;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("open session");
  });
});
