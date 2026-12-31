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
import { removeChatEvidence } from "./chat-evidence";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";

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

  test("a shown page takes the files it names, and what they name", async () => {
    const ctx = await createTestAppContext();
    road(ctx);
    const chat = await newChat(ctx, "page");
    const dir = folderTold(ctx, chat);
    for (const name of ["styles", "img"]) mkdirSync(join(dir, "report", name), { recursive: true });
    const page = join(dir, "report", "index.html");
    writeFileSync(page, `<link href="styles/site.css?v=2"><img src='img/one%20a.png'><img srcset="img/two.png 1x, img/three.png 2x">` +
      `<img src=img/four.png><a href="https://example.com/img/scratch.png">x</a><img src="${join(dir, "full.png")}">`);
    writeFileSync(join(dir, "report", "styles", "site.css"), `body { background: url("../img/back.png") }`);
    for (const name of ["one a", "two", "three", "four", "back", "scratch"]) write(join(dir, "report", "img"), `${name}.png`);
    write(dir, "full.png");
    ctx.appendLocalMessage(chat.sessionKey, "assistant", `MEDIA:${page}`);

    await call(ctx, "DELETE", `/api/topics/${chat.id}`, { archived: true });
    await until(() => !existsSync(dir));

    const now = ctx.loadLocalMessages(chat.sessionKey).at(-1)!.content.split("MEDIA:")[1]!.trim();
    for (const rel of ["styles/site.css", "img/one a.png", "img/two.png", "img/three.png", "img/four.png", "img/back.png"]) {
      expect(existsSync(join(now, "..", rel))).toBe(true);
    }
    // Only an address on the web names it.
    expect(existsSync(join(now, "..", "img", "scratch.png"))).toBe(false);
    const full = /src="([^"]*full\.png)"/.exec(readFileSync(now, "utf8"))![1]!;
    expect(readFileSync(full, "utf8")).toBe("full.png");
  });

  test("the search of the messages lets the server answer, and reads nothing older than the chat", async () => {
    const ctx = await createTestAppContext();
    const chat = await newChat(ctx, "long");
    const elsewhere = await newChat(ctx, "elsewhere");
    const dir = folderTold(ctx, chat);
    const shown = write(dir, "shown.png");
    const insert = ctx.db.prepare("INSERT INTO messages (id, session_key, role, content, timestamp) VALUES (?, ?, 'assistant', ?, ?)");
    ctx.db.transaction(() => {
      insert.run("before", elsewhere.sessionKey, `MEDIA:${shown}`, "2000-01-01T00:00:00.000Z");
      for (let i = 0; i < 3000; i++) insert.run(`m${i}`, elsewhere.sessionKey, "hello", new Date().toISOString());
      insert.run("after", elsewhere.sessionKey, `MEDIA:${shown}`, new Date().toISOString());
    })();

    let turns = 0;
    let over = false;
    const tick = (): void => {
      turns++;
      if (!over) setTimeout(tick, 0);
    };
    setTimeout(tick, 0);
    let turnsAtTrash = 0;
    // Written between the search and the rewrite: it stays.
    const meanwhile = (): null => {
      ctx.db.run("UPDATE messages SET content = content || ' and more' WHERE id = 'after'");
      return null;
    };
    const why = await removeChatEvidence({
      db: ctx.db, topicId: chat.id, dir, attachmentsDir: join(ROOT, "kept"), taken: meanwhile,
      trash: (path) => { turnsAtTrash = turns; return fakeTrash(path); },
    });
    over = true;

    expect(why).toBeNull();
    // 3000 rows are six steps: the loop turned between them.
    expect(turnsAtTrash).toBeGreaterThanOrEqual(6);
    const content = (id: string): string => (ctx.db.query("SELECT content FROM messages WHERE id = ?").get(id) as { content: string }).content;
    expect(content("after")).toContain(join("chat-attachments", chat.id, "shown.png"));
    expect(content("after")).toEndWith("shown.png and more");
    expect(content("before")).toBe(`MEDIA:${shown}`);
  });
});
