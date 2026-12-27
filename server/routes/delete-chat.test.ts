/**
 * «Delete forever»: everything of one chat goes (database, files, engine
 * transcript, memory), what another chat also uses stays, and only a person
 * can ask. Fake data only.
 *
 * @covers CHAT-DELETE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import { personKeyStore, setRootAnchorForTests } from "../lib/person-key-store";
import type { AppContext, Topic } from "../types";
import type { DeletionFiles, DeletionPreview } from "../../shared/delete-chat";

const ROOT = testTmpDir("delete-chat");
const before = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME, home: process.env.TOPICS_HOME };
beforeAll(() => {
  setupTestDataDir(`${ROOT}/data`);
  process.env.CLAUDE_CONFIG_DIR = `${ROOT}/claude`;
  process.env.CODEX_HOME = `${ROOT}/codex`;
  process.env.TOPICS_HOME = `${ROOT}/home`;
});
afterAll(() => {
  for (const [key, value] of [["CLAUDE_CONFIG_DIR", before.claude], ["CODEX_HOME", before.codex], ["TOPICS_HOME", before.home]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanupTestDataDir(ROOT);
});

const file = (path: string, content = "x") => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
};

function saveTopic(ctx: AppContext, id: string, extra: Partial<Topic> = {}): Topic {
  const t = {
    id, name: `chat ${id}`, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`,
    color: "#5865f2", icon: "MessageSquare", createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), archived: false, ...extra,
  } as unknown as Topic;
  ctx.saveSingleTopic(t);
  return t;
}

const routers = new WeakMap<AppContext, ReturnType<typeof createTopicsRouter>>();

/** One router per context, as in the server: the confirmation tokens live in it. */
async function call(ctx: AppContext, path: string, init: RequestInit = {}) {
  const router = routers.get(ctx) ?? createTopicsRouter(ctx);
  routers.set(ctx, router);
  const url = new URL(`http://t.test${path}`);
  const res = await router(new Request(url, init), url, url.pathname, init.method ?? "GET");
  return { status: res!.status, body: await res!.json() as any };
}

const PERSON = { Origin: "http://t.test", "Content-Type": "application/json", "X-Topics-Action-Origin": "interface" };

async function fixture(suffix: string) {
  const ctx = await createTestAppContext();
  const chat = saveTopic(ctx, `gone${suffix}`);
  const other = saveTopic(ctx, `kept${suffix}`);
  const child = saveTopic(ctx, `child${suffix}`, { parentId: chat.id });
  const secret = `SECRET-${suffix}-needle`;

  const mine = file(join(ctx.UPLOADS_DIR, `${Date.now()}-mine-${suffix}.txt`), secret);
  const shared = file(join(ctx.UPLOADS_DIR, `${Date.now()}-shared-${suffix}.txt`), "shared");
  const shot = file(join(`${ROOT}/home`, "media", "agent-screenshots", `1700000000000-${chat.id}-abc123.jpg`));
  ctx.appendLocalMessage(chat.sessionKey, "user", `[Attached file: ${mine}]\n[Attached file: ${shared}]\n${secret}`);
  ctx.appendLocalMessage(chat.sessionKey, "assistant", `done ${secret}`);
  ctx.appendLocalMessage(other.sessionKey, "user", `also ${shared}`);

  const now = new Date().toISOString();
  const session = `11111111-1111-1111-1111-${suffix.padStart(12, "0")}`;
  const old = `22222222-2222-2222-2222-${suffix.padStart(12, "0")}`;
  const put = ctx.db.prepare("INSERT OR REPLACE INTO claude_code_sessions (session_key, claude_session_id, created_at, updated_at) VALUES (?, ?, ?, ?)");
  put.run(chat.sessionKey, old, now, now);
  put.run(chat.sessionKey, session, now, now);
  const transcripts = [old, session].map((id) => file(join(`${ROOT}/claude/projects/-p/${id}.jsonl`), secret));
  file(join(`${ROOT}/claude/projects/-p/${session}/tool-results/a.txt`), secret);
  const memory = join(`${ROOT}/claude/projects/-cards-${suffix}/memory`);
  const born = file(join(memory, "born.md"), `---\nname: born\nmetadata:\n  originSessionId: ${old}\n---\n${secret}\n`);
  const born2 = file(join(memory, "born2.md"), `---\nname: born2\noriginSessionId: ${session}\n---\nbody\n`);
  const unknown = file(join(memory, "unknown.md"), "---\nname: unknown\n---\nbody\n");
  file(join(memory, "MEMORY.md"), "- [born](born.md) secret\n- [born2](born2.md)\n- [unknown](unknown.md)\n");
  const topicMemory = file(join(ctx.STATE_DIR, "memory", `${chat.id}.md`), secret);

  return { ctx, chat, other, child, secret, mine, shared, shot, transcripts, memory, born, born2, unknown, topicMemory, store: `project:-cards-${suffix}` };
}

/** Puts tool calls on the last row of a chat, as a provider stores them. */
function toolCalls(ctx: AppContext, sessionKey: string, calls: unknown[]) {
  ctx.db.run(
    "UPDATE messages SET tool_calls = ? WHERE rowid = (SELECT MAX(rowid) FROM messages WHERE session_key = ?)",
    [JSON.stringify(calls), sessionKey],
  );
}

/** The confirmation as the dialog builds it: the survey, then the files. */
const preview = async (ctx: AppContext, id: string) => {
  const shown = (await call(ctx, `/api/topics/${id}/deletion`, { headers: PERSON })).body as DeletionPreview;
  const files = (await call(ctx, `/api/topics/${id}/deletion/files?token=${shown.token}`, { headers: PERSON })).body as DeletionFiles;
  return { ...shown, ...files };
};
const remove = (ctx: AppContext, id: string, body: unknown) =>
  call(ctx, `/api/topics/${id}/deletion`, { method: "POST", headers: PERSON, body: JSON.stringify(body) });

describe("delete a chat forever", () => {
  test("only a person can ask, and only with the token of a fresh confirmation", async () => {
    const f = await fixture("1");
    const path = `/api/topics/${f.chat.id}/deletion`;
    const body = JSON.stringify({ token: (await preview(f.ctx, f.chat.id)).token });
    const refused: Array<Record<string, string>> = [
      { "Content-Type": "application/json" }, // no browser Origin
      { ...PERSON, "X-Topics-Agent": "nightly" },
      { ...PERSON, "X-Topics-Session-Token": "a".repeat(64) },
      { ...PERSON, "X-Topics-Session-Key": "topic%3Ax" },
    ];
    for (const headers of refused) {
      const res = await call(f.ctx, path, { method: "POST", headers, body });
      expect([res.status, res.body.code]).toEqual([403, "person_only"]);
    }
    const bad = await remove(f.ctx, f.chat.id, { token: "nope" });
    expect([bad.status, bad.body.code]).toEqual([409, "confirmation_required"]);
    expect(f.ctx.getTopicById(f.chat.id)).not.toBeNull();
    expect(existsSync(f.mine)).toBe(true);
  });

  test("everything of the chat goes, what others use stays, only the ticked card leaves", async () => {
    const f = await fixture("2");
    const send = (path: string, init: RequestInit = {}) => call(f.ctx, path, init);
    f.ctx.db.prepare("INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('wait-2', ?, 'file', '/tmp/x', '2099-01-01', '2026-01-01')").run(f.chat.sessionKey);
    const shown = await preview(f.ctx, f.chat.id);
    expect(shown).toMatchObject({ messages: 2, childChats: 1, cardsWithoutOrigin: 0, openCards: [], sharedFiles: ["shared-2.txt"] });
    expect(shown.files.sort()).toEqual([`1700000000000-${f.chat.id}-abc123.jpg`, "mine-2.txt"]);
    expect(shown.memoryCards.map((c) => c.file).sort()).toEqual(["born.md", "born2.md"]);

    const res = await send(`/api/topics/${f.chat.id}/deletion`, {
      method: "POST", headers: PERSON, body: JSON.stringify({ token: shown.token, cards: [{ storeId: f.store, file: "born.md" }, { storeId: f.store, file: "unknown.md" }] }),
    });
    expect(res).toEqual({ status: 200, body: { ok: true } });

    expect(f.ctx.getTopicById(f.chat.id)).toBeNull();
    expect((await send("/api/search", { method: "POST", body: JSON.stringify({ query: f.secret }) })).body.results).toEqual([]);
    for (const path of [f.mine, f.shot, ...f.transcripts, f.born, f.topicMemory, join(`${ROOT}/claude/projects/-p`, "11111111-1111-1111-1111-000000000002")]) {
      expect([path, existsSync(path)]).toEqual([path, false]);
    }
    expect(existsSync(f.shared)).toBe(true);
    // Not ticked, and a card with no recorded origin even when named.
    expect(existsSync(f.born2)).toBe(true);
    expect(existsSync(f.unknown)).toBe(true);
    expect(readFileSync(join(f.memory, "MEMORY.md"), "utf8")).toBe("- [born2](born2.md)\n- [unknown](unknown.md)\n");
    // Not even in the freed pages of the database file.
    expect(readFileSync(f.ctx.db.filename).includes(f.secret)).toBe(false);

    // A wait left behind would wake a chat that is gone.
    expect(f.ctx.db.query("SELECT id FROM local_waits WHERE session_key = ?").all(f.chat.sessionKey)).toEqual([]);
    expect(f.ctx.getTopicById(f.child.id)?.parentId ?? null).toBeNull();
    expect(f.ctx.loadLocalMessages(f.other.sessionKey)).toHaveLength(1);
    // A late write does not bring it back.
    f.ctx.appendLocalMessage(f.chat.sessionKey, "assistant", "late");
    expect(f.ctx.db.query("SELECT COUNT(*) AS n FROM messages WHERE session_key = ?").get(f.chat.sessionKey)).toEqual({ n: 0 });
  });

  test("a file the chat only names stays: a download, a cited logo, another chat's photo", async () => {
    const f = await fixture("4");
    const media = join(`${ROOT}/home`, "media");
    const downloaded = file(join(media, "listino-scaricato.pdf"));
    const logo = file(join(media, "logo-aziendale.png"));
    const photo = file(join(media, "foto-di-un-altra-chat.jpg"));
    const written = file(join(media, "report-scritto-qui.md"));
    f.ctx.appendLocalMessage(f.chat.sessionKey, "user", `metti il logo ${logo} e la foto ${photo}`);
    toolCalls(f.ctx, f.chat.sessionKey, [
      { id: "1", name: "Bash", args: { command: `curl -o ${downloaded} https://example.test/l.pdf` }, status: "success", result: downloaded },
      { id: "2", name: "Write", args: { file_path: written, content: "x" }, status: "success", result: "ok" },
    ]);
    // The other chat made the photo: only its tool result says so.
    f.ctx.appendLocalMessage(f.other.sessionKey, "assistant", "fatto");
    toolCalls(f.ctx, f.other.sessionKey, [{ id: "3", name: "Bash", args: { command: "camera" }, status: "success", result: `saved ${photo}` }]);

    const shown = await preview(f.ctx, f.chat.id);
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    for (const path of [downloaded, logo, photo]) expect([path, existsSync(path)]).toEqual([path, true]);
    for (const path of [written, f.mine]) expect([path, existsSync(path)]).toEqual([path, false]);
  });

  test("a file only the long output of another chat's tool names stays", async () => {
    const f = await fixture("9");
    const shot = file(join(f.ctx.UPLOADS_DIR, `${Date.now()}-named-in-a-long-output.txt`));
    f.ctx.appendLocalMessage(f.chat.sessionKey, "user", `[Attached file: ${shot}]`);
    // Long enough to be moved out of the message, into `message_tool_outputs`.
    const output = `${"a line of output\n".repeat(2000)}${shot}\n`;
    f.ctx.appendLocalMessage(f.other.sessionKey, "assistant", "done", undefined, [
      { kind: "tool", toolCall: { id: "t9", name: "Bash", status: "success", detail: { type: "shell", command: "ls", output } } },
    ] as never);
    expect(f.ctx.db.query("SELECT COUNT(*) AS n FROM message_tool_outputs").get()).toEqual({ n: 1 });
    const shown = await preview(f.ctx, f.chat.id);
    expect(shown.sharedFiles.sort()).toEqual(["named-in-a-long-output.txt", "shared-9.txt"]);
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    expect(existsSync(shot)).toBe(true);
  });

  test("the files are listed before anything can be confirmed, and no other file goes", async () => {
    const f = await fixture("5");
    const shown = (await call(f.ctx, `/api/topics/${f.chat.id}/deletion`, { headers: PERSON })).body as DeletionPreview;
    const early = await remove(f.ctx, f.chat.id, { token: shown.token });
    expect([early.status, early.body.code]).toEqual([409, "confirmation_required"]);

    const listed = await preview(f.ctx, f.chat.id);
    // Attached after the list was shown: nobody confirmed it.
    const late = file(join(f.ctx.UPLOADS_DIR, `${Date.now()}-late-5.txt`));
    f.ctx.appendLocalMessage(f.chat.sessionKey, "user", `[Attached file: ${late}]`);
    expect((await remove(f.ctx, f.chat.id, { token: listed.token })).status).toBe(200);
    expect([existsSync(f.mine), existsSync(late)]).toEqual([false, true]);
  });

  test("an open card of the chat is named by the confirmation", async () => {
    const f = await fixture("6");
    const now = new Date().toISOString();
    f.ctx.db.run(
      "INSERT INTO tasks (id, project_id, text, status, assigned_topic_id, created_at, updated_at) VALUES ('card-6', 'p', 'Sistema il preventivo', 'in_progress', ?, ?, ?)",
      [f.chat.id, now, now],
    );
    expect((await preview(f.ctx, f.chat.id)).openCards).toEqual(["Sistema il preventivo"]);
    f.ctx.db.run("UPDATE tasks SET status = 'done' WHERE id = 'card-6'");
    expect((await preview(f.ctx, f.chat.id)).openCards).toEqual([]);
  });

  test("the scan of the files lets the server answer meanwhile", async () => {
    const f = await fixture("7");
    // Enough words elsewhere that the scan takes several slices on a fast machine too (600 rows gave two).
    const filler = "parole ".repeat(20_000);
    const insert = f.ctx.db.prepare("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES (?, ?, 'assistant', ?, ?, ?)");
    const now = new Date().toISOString();
    f.ctx.db.transaction(() => {
      for (let i = 0; i < 2400; i++) insert.run(`filler-${i}`, f.other.sessionKey, filler, now, 100 + i);
    })();
    let turns = 0;
    let scanning = true;
    const tick = () => { if (scanning) { turns++; setImmediate(tick); } };
    setImmediate(tick);
    await preview(f.ctx, f.chat.id);
    scanning = false;
    expect(turns).toBeGreaterThan(2);
  });

  test("with a person key registered, deleting needs the signature", async () => {
    const f = await fixture("8");
    const shown = await preview(f.ctx, f.chat.id);
    const raw = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const home = `${ROOT}/home`;
    setRootAnchorForTests(null);
    await personKeyStore(home).write(raw, false);
    try {
      const res = await remove(f.ctx, f.chat.id, { token: shown.token });
      expect([res.status, res.body.code]).toEqual([403, "person_only"]);
      expect(f.ctx.getTopicById(f.chat.id)).not.toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
      setRootAnchorForTests(undefined);
    }
  });

  test("a piece that will not go is named, and the chat is not reported deleted", async () => {
    const f = await fixture("3");
    const index = file(join(f.ctx.SESSIONS_DIR, "sessions.json"), "{ not json");
    const shown = await preview(f.ctx, f.chat.id);
    const res = await remove(f.ctx, f.chat.id, { token: shown.token });
    writeFileSync(index, "{}");
    expect([res.status, res.body.failures.map((x: { part: string }) => x.part)]).toEqual([500, ["search"]]);
    // What already went is said, and so is what is still there.
    expect(res.body).toMatchObject({ removed: ["files", "transcript", "memory"], remaining: ["database"], archived: false });
    expect(f.ctx.getTopicById(f.chat.id)).not.toBeNull();
    expect(f.ctx.loadLocalMessages(f.chat.sessionKey)).toHaveLength(2);
    // Asked again once the cause is gone, it goes through.
    expect((await remove(f.ctx, f.chat.id, { token: (await preview(f.ctx, f.chat.id)).token })).status).toBe(200);
    expect(f.ctx.getTopicById(f.chat.id)).toBeNull();
  });
});
