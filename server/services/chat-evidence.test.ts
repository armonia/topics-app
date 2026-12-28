/**
 * @covers WORKTREE-23
 *
 * A chat has its own evidence folder: the context names it, archiving the chat removes it through the road a
 * closed card takes, and what the chat showed still opens.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { slackMs } from "../../tests/helpers/time-slack";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { decodeCol, encodeCol } from "../../shared/message-blob";
import { assembleTopicContext } from "../context/assemble";
import { insertSubagent } from "../lib/subagent-store";
import { createTopicsRouter } from "../routes/topics";
import type { AppContext, Topic } from "../types";
import { onChatArchived } from "./card-close";
import { createCardCloseRoad } from "./card-close-cleanup";
import { defaultRunGit } from "./own-commits";

const ROOT = testTmpDir("chat-evidence");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

async function call(ctx: AppContext, method: string, path: string, body: unknown): Promise<any> {
  const url = new URL(`http://t.test${path}`);
  const req = new Request(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const res = await createTopicsRouter(ctx)(req, url, url.pathname, method);
  expect(res!.status).toBeLessThan(300);
  return res!.json();
}

const newChat = async (ctx: AppContext, name: string): Promise<Topic> =>
  ctx.getTopicById((await call(ctx, "POST", "/api/topics", { name })).id)!;

/** The folder the chat is told about, read off its own context. */
function folderTold(ctx: AppContext, topic: Topic): string {
  const env = assembleTopicContext(ctx, { sessionKey: topic.sessionKey, providerName: "claude" });
  const text = env.systemBlocks.find((b) => b.id === "synthetic:browser-instruction")!.content;
  return /go in (.+?) \(create it/.exec(text)![1]!;
}

function road(ctx: AppContext): void {
  const closer = createCardCloseRoad({
    db: ctx.db, worktreeStore: { list: () => [] }, trash: fakeTrash, reportDir: join(ROOT, "reports"),
    isInFlight: () => false, previewTeardown: async () => {}, readProcesses: async () => [], closeDelaysMs: [10, 10, 10],
  } as unknown as Parameters<typeof createCardCloseRoad>[0], {
    git: defaultRunGit, platform: process.platform, readSettings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50 }),
    repoOf: () => null, isOurs: () => false, runningSubagentCwds: () => [], topicsProcessRunsIn: () => false, announce: () => {},
  });
  onChatArchived(ctx.db, closer.closeChat);
}

async function until(what: () => boolean): Promise<void> {
  const end = Date.now() + slackMs(20_000);
  while (!what()) {
    if (Date.now() > end) throw new Error("not in time");
    await Bun.sleep(20);
  }
}

const write = (dir: string, name: string): string => {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, name);
  return path;
};

describe("a chat's evidence folder", () => {
  test("archiving removes it, what was shown still opens, another chat keeps its own", async () => {
    const ctx = await createTestAppContext();
    road(ctx);
    const chat = await newChat(ctx, "evidence");
    const other = await newChat(ctx, "other");
    const dir = folderTold(ctx, chat);
    const otherDir = folderTold(ctx, other);
    expect(dir).toContain(join("media", "chat-evidence", chat.id));
    expect(otherDir).not.toBe(dir);

    // A sub-agent writes into the folder of the chat that launched it.
    const child = await newChat(ctx, "child");
    insertSubagent(ctx.db, {
      id: child.id, parentSessionKey: chat.sessionKey, name: "child", model: null, agentType: null, effort: null,
      promptSnippet: null, cwd: ROOT, branch: null, claudeSessionId: null, createdAt: new Date().toISOString(),
      runtime: "topics", sessionKey: child.sessionKey,
    });
    expect(folderTold(ctx, child)).toBe(dir);

    const shown = write(dir, "shown one.png");
    const worked = write(dir, "frame.png");
    write(dir, "scratch.png");
    const opened = write(dir, "opened.png");
    const asked = write(dir, "asked.png");
    const byChild = write(dir, "child.png");
    const attached = write(dir, "attached.png");
    write(otherDir, "theirs.png");

    ctx.appendLocalMessage(chat.sessionKey, "assistant", `Here it is\nMEDIA:${shown}`);
    ctx.appendLocalMessage(child.sessionKey, "assistant", `MEDIA:${byChild}`);
    const calls = ctx.appendLocalMessage(chat.sessionKey, "assistant", "done");
    // Packed, as a long row is stored: what a pane opened counts, what a shell only listed does not.
    const blocks = JSON.stringify([
      { kind: "tool", toolCall: { name: "mcp__topics__open_browser_pane", args: { url: opened }, result: `[media: ${opened}]` } },
      { kind: "tool", toolCall: { name: "Bash", args: { command: `ls ${worked} ${"x".repeat(600)}` } } },
    ]);
    ctx.db.run("UPDATE messages SET blocks = ? WHERE id = ?", [encodeCol(blocks) as Uint8Array, calls.id]);
    ctx.db.run("INSERT INTO open_questions (id, topic_id, question, options_json, created_at) VALUES ('q', ?, 'which?', ?, '2026-01-01')",
      [chat.id, JSON.stringify({ images: [asked], options: [] })]);
    ctx.db.run("INSERT INTO ui_state (key, value) VALUES ('evidence-test', ?)", [JSON.stringify({ url: `/api/media?path=${encodeURIComponent(attached)}` })]);

    await call(ctx, "DELETE", `/api/topics/${chat.id}`, { archived: true });
    await until(() => !existsSync(dir));

    const texts = ctx.loadLocalMessages(chat.sessionKey).concat(ctx.loadLocalMessages(child.sessionKey)).map((m) => m.content);
    for (const [was, text] of [[shown, texts.find((t) => t.startsWith("Here it is"))!], [byChild, texts.find((t) => t.includes("child.png"))!]]) {
      const now = text.split("MEDIA:")[1]!.trim();
      expect(now).not.toBe(was);
      expect(readFileSync(now, "utf8")).toBe(was.split("/").pop()!);
    }
    const stored = decodeCol((ctx.db.query("SELECT blocks FROM messages WHERE id = ?").get(calls.id) as { blocks: unknown }).blocks)!;
    const openedNow = (JSON.parse(stored) as { toolCall: { args: { url: string } } }[])[0]!.toolCall.args.url;
    expect(readFileSync(openedNow, "utf8")).toBe("opened.png");
    const images = JSON.parse((ctx.db.query("SELECT options_json AS o FROM open_questions WHERE id = 'q'").get() as { o: string }).o).images as string[];
    expect(readFileSync(images[0]!, "utf8")).toBe("asked.png");
    const url = JSON.parse((ctx.db.query("SELECT value FROM ui_state WHERE key = 'evidence-test'").get() as { value: string }).value).url as string;
    expect(readFileSync(decodeURIComponent(url.split("path=")[1]!), "utf8")).toBe("attached.png");
    // Only worked on, never shown: gone with the folder.
    expect(existsSync(join(openedNow, "..", "frame.png"))).toBe(false);
    expect(existsSync(join(openedNow, "..", "scratch.png"))).toBe(false);
    expect(existsSync(join(otherDir, "theirs.png"))).toBe(true);

    await call(ctx, "DELETE", `/api/topics/${chat.id}`, { archived: false });
    expect(folderTold(ctx, ctx.getTopicById(chat.id)!)).toBe(dir);
  });

  test("a whole project archived at once removes its chats' folders too", async () => {
    const ctx = await createTestAppContext();
    road(ctx);
    const chat = await newChat(ctx, "bulk");
    const projectPath = join(ROOT, "project");
    ctx.saveSingleTopic({ ...chat, projectPath });
    const dir = folderTold(ctx, chat);
    write(dir, "frame.png");
    await call(ctx, "POST", "/api/topics/bulk-archive", { projectPath, archived: true });
    await until(() => !existsSync(dir));
  });
});
