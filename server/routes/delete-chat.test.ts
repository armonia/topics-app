/**
 * «Delete forever»: everything of one chat goes (database, files, engine
 * transcript, memory), what another chat also uses stays, and only a person
 * can ask. Fake data only.
 *
 * @covers CHAT-DELETE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setupTestDataDir, createTestAppContext, cleanupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import { setDeleteChatTrashForTests } from "./delete-chat";
import * as deletionRoutes from "./delete-chat";
import { beginWatch } from "../lib/chat-rows";
import { onChatArchived } from "../services/card-close";
import { personKeyStore, setRootAnchorForTests } from "../lib/person-key-store";
import type { AppContext, Topic } from "../types";
import type { DeletionFiles, DeletionPreview } from "../../shared/delete-chat";

const ROOT = testTmpDir("delete-chat");
const before = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME, home: process.env.TOPICS_HOME, channels: process.env.JARVIS_CHANNELS_HOME };
beforeAll(() => {
  setupTestDataDir(`${ROOT}/data`);
  process.env.CLAUDE_CONFIG_DIR = `${ROOT}/claude`;
  process.env.CODEX_HOME = `${ROOT}/codex`;
  process.env.TOPICS_HOME = `${ROOT}/home`;
  process.env.JARVIS_CHANNELS_HOME = `${ROOT}/channels`;
  // Never the Trash of whoever runs the tests.
  setDeleteChatTrashForTests(null);
  // Nor the LaunchAgents of their machine.
  deletionRoutes.setDeleteChatStartupDirForTests?.(`${ROOT}/launch-agents`);
});
afterAll(() => {
  setDeleteChatTrashForTests(undefined);
  deletionRoutes.setDeleteChatStartupDirForTests?.(null);
  for (const [key, value] of [["CLAUDE_CONFIG_DIR", before.claude], ["CODEX_HOME", before.codex], ["TOPICS_HOME", before.home], ["JARVIS_CHANNELS_HOME", before.channels]] as const) {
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
  return { ...shown, files: files.files.map((x) => x.name), sharedFiles: files.sharedFiles.map((x) => x.name), listed: files };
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
      { id: "2", name: "Write", args: { file_path: written, content: "x" }, status: "success", result: `File created successfully at: ${written}` },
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

  test("a file the chat only rewrote stays: nothing proves it was not there before", async () => {
    const f = await fixture("10");
    const media = join(`${ROOT}/home`, "media", "w10");
    const [rewritten, native, codex, created, nativeNew] = ["rewritten.md", "native-rewrite.md", "codex-added.md", "created-here.md", "native-new.md"]
      .map((n) => file(join(media, n)));
    const call_ = (id: string, name: string, path: string, result: string) => ({ id, name, args: { file_path: path, content: "x" }, status: "success", result });
    toolCalls(f.ctx, f.chat.sessionKey, [
      call_("1", "Write", rewritten!, `The file ${rewritten} has been updated successfully.`),
      call_("2", "write_file", native!, `scritto ${native} (1 byte)`),
      call_("3", "write", codex!, ""),
      call_("4", "Write", created!, `File created successfully at: ${created}`),
      call_("5", "write_file", nativeNew!, `creato ${nativeNew} (1 byte)`),
    ]);
    const shown = await preview(f.ctx, f.chat.id);
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    expect([rewritten, native, codex, created, nativeNew].map((p) => existsSync(p!))).toEqual([true, true, true, false, false]);
  });

  /** A file this chat provably created, alone in its folder unless `folder` says otherwise. */
  const madeBy = (ctx: AppContext, sessionKey: string, paths: string[]) => {
    for (const path of paths) file(path);
    toolCalls(ctx, sessionKey, paths.map((path, i) => ({
      id: `w${i}`, name: "Write", args: { file_path: path, content: "x" }, status: "success", result: `File created successfully at: ${path}`,
    })));
  };

  test("named any other way, or through its folder, a file stays", async () => {
    const f = await fixture("11");
    const media = join(`${ROOT}/home`, "media");
    const at = (path: string) => join(media, path);
    // What the other side says, and the file it is about.
    const cases: Array<[file: string, said: string]> = [
      ["by-folder/quarterly-figures.txt", `everything is in ${at("by-folder")}`],
      ["by-star/monthly-figures.txt", `cp ${at("by-star")}/*.txt /backup`],
      ["by-parent/deep/nested-figures.txt", `tar cf x.tar ${at("by-parent")}/`],
      ["by-escape/nota spese.txt", "cat nota\\ spese.txt"],
      ["by-url/nota di credito.txt", "/open?f=nota%20di%20credito.txt"],
      ["by-accent/perche\u0301-no.txt", "leggi perch\u00e9-no.txt"],
      ["by-case/Offerta-Finale.TXT", "open offerta-finale.txt"],
      ["by-cd/a.txt", `cd ${at("by-cd")} && cat a.txt`],
      ["by-relative/b.txt", "cat media/by-relative/b.txt"],
      ["c.txt", `cd ${media} && cat c.txt`],
    ];
    const paths = cases.map(([name]) => at(name));
    const alone = at("nobody/never-named-elsewhere.txt");
    madeBy(f.ctx, f.chat.sessionKey, [...paths, alone]);
    // The command keeps its escapes, as a provider stores it.
    f.ctx.appendLocalMessage(f.other.sessionKey, "assistant", "fatto");
    toolCalls(f.ctx, f.other.sessionKey, cases.map(([, said], i) => ({ id: `c${i}`, name: "Bash", args: { command: said }, status: "success", result: "" })));

    const shown = await preview(f.ctx, f.chat.id);
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    expect(paths.filter((p) => !existsSync(p))).toEqual([]);
    expect(existsSync(alone)).toBe(false);
  });

  test("a goal, the interface state, a memory and a system prompt name files too", async () => {
    const f = await fixture("12");
    const media = join(`${ROOT}/home`, "media", "p12");
    const [goal, ui, memory, prompt] = ["in-a-goal.txt", "in-ui-state.txt", "in-a-memory.txt", "in-a-prompt.txt"].map((n) => join(media, n));
    madeBy(f.ctx, f.chat.sessionKey, [goal!, ui!, memory!, prompt!]);
    const now = new Date().toISOString();
    f.ctx.db.run("INSERT INTO topic_goals (id, topic_id, content, created_at) VALUES ('g12', ?, 'ship in-a-goal.txt', ?)", [f.other.id, now]);
    f.ctx.db.run("INSERT INTO ui_state (key, value) VALUES ('tabs-12', '[\"in-ui-state.txt\"]')");
    f.ctx.db.run("INSERT INTO memory (scope, topic_id, content, updated_at) VALUES ('global', '__global__', 'see in-a-memory.txt', ?)", [now]);
    f.ctx.db.run("UPDATE topics SET system_prompt = 'read in-a-prompt.txt first' WHERE id = ?", [f.other.id]);
    const shown = await preview(f.ctx, f.chat.id);
    expect(shown.sharedFiles).toEqual(expect.arrayContaining(["in-a-goal.txt", "in-ui-state.txt", "in-a-memory.txt", "in-a-prompt.txt"]));
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    expect([goal, ui, memory, prompt].map((p) => existsSync(p!))).toEqual([true, true, true, true]);
  });

  for (const [how, write] of [
    ["a new row", (ctx: AppContext, key: string, said: string) => ctx.appendLocalMessage(key, "user", said)],
    ["a row already read, changed", (ctx: AppContext, key: string, said: string) =>
      ctx.db.run("UPDATE messages SET content = ? WHERE rowid = (SELECT MIN(rowid) FROM messages WHERE session_key = ?)", [said, key])],
  ] as const) {
    test(`named while the deletion runs, by ${how}: the file stays`, async () => {
      const n = how === "a new row" ? "13" : "14";
      const f = await fixture(n);
      const pair = [`first-of-pair-${n}.txt`, `second-of-pair-${n}.txt`].map((name) => join(`${ROOT}/home`, "media", `r${n}`, name));
      madeBy(f.ctx, f.chat.sessionKey, pair);
      const bin = join(ROOT, `bin-${n}`);
      mkdirSync(bin, { recursive: true });
      let spared = "";
      // The first of the pair to go stands for the moment another chat names the other one.
      setDeleteChatTrashForTests(async (path) => {
        if (!spared && pair.includes(path)) {
          spared = pair.find((p) => p !== path)!;
          write(f.ctx, f.other.sessionKey, `use ${basename(spared)}`);
        }
        renameSync(path, join(bin, `${Date.now()}-${Math.random()}-${basename(path)}`));
        return { ok: true };
      });
      try {
        const shown = await preview(f.ctx, f.chat.id);
        expect(shown.trash).toBe(true);
        expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
        expect(spared).not.toBe("");
        expect(pair.filter((p) => existsSync(p))).toEqual([spared]);
        // Nothing left of the watch.
        expect(f.ctx.db.query("SELECT COUNT(*) AS n FROM chat_deletion_touched").get()).toEqual({ n: 0 });
      } finally {
        setDeleteChatTrashForTests(null);
      }
    });
  }

  test("what goes is moved to the Trash, and a file the Trash refuses stays", async () => {
    const f = await fixture("15");
    const bin = join(ROOT, "bin-15");
    mkdirSync(bin, { recursive: true });
    const moved: string[] = [];
    let refuse = true;
    setDeleteChatTrashForTests(async (path) => {
      if (refuse && path === f.mine) return { ok: false, error: "the Trash is on another disk" };
      moved.push(path);
      renameSync(path, join(bin, `${moved.length}-${basename(path)}`));
      return { ok: true };
    });
    try {
      const stuck = await remove(f.ctx, f.chat.id, { token: (await preview(f.ctx, f.chat.id)).token });
      expect([stuck.status, stuck.body.failures.map((x: { part: string }) => x.part)]).toEqual([500, ["files"]]);
      expect(existsSync(f.mine)).toBe(true);
      refuse = false;
      expect((await remove(f.ctx, f.chat.id, { token: (await preview(f.ctx, f.chat.id)).token })).status).toBe(200);
      expect(moved).toEqual(expect.arrayContaining([f.mine, f.shot, ...f.transcripts, f.topicMemory]));
    } finally {
      setDeleteChatTrashForTests(null);
    }
  });

  test("a sub-agent with no chat of its own stops the deletion while it works, and is counted", async () => {
    const f = await fixture("16");
    const session = "33333333-3333-3333-3333-000000000016";
    const transcript = file(join(`${ROOT}/claude/projects/-p/${session}.jsonl`), "agent");
    f.ctx.db.run(
      "INSERT INTO subagents (id, parent_session_key, name, cwd, claude_session_id, state, created_at) VALUES ('a16', ?, 'helper', '/tmp', ?, 'running', 'x')",
      [f.chat.sessionKey, session],
    );
    const shown = await preview(f.ctx, f.chat.id);
    expect(shown).toMatchObject({ subagents: 1, runningSubagents: 1 });
    const res = await remove(f.ctx, f.chat.id, { token: shown.token });
    expect([res.status, res.body.code]).toEqual([409, "subagents_running"]);
    expect([existsSync(transcript), existsSync(f.mine), f.ctx.getTopicById(f.chat.id) !== null]).toEqual([true, true, true]);
    f.ctx.db.run("UPDATE subagents SET state = 'retired' WHERE id = 'a16'");
    expect((await remove(f.ctx, f.chat.id, { token: (await preview(f.ctx, f.chat.id)).token })).status).toBe(200);
    expect(existsSync(transcript)).toBe(false);
  });

  test("nothing keeps naming the deleted chat", async () => {
    const f = await fixture("17");
    const key = f.chat.sessionKey;
    f.ctx.db.run("INSERT INTO mail_waits (id, owner_kind, owner_id, mailbox, from_match, since, expires_at, created_at) VALUES ('m17', 'chat', ?, 'b', 'a', 'x', 'x', 'x')", [key]);
    f.ctx.db.run("INSERT INTO usage_records (id, timestamp, session_key, model) VALUES ('u17', 1, ?, 'm')", [key]);
    f.ctx.db.run("INSERT INTO terminal_sessions (id, name, cwd, created_at, parent_session_key) VALUES ('t17', 'n', '/tmp', 'x', ?)", [key]);
    f.ctx.db.run("INSERT INTO tool_grants (pattern, created_at, created_by_session) VALUES ('Bash(ls17)', 'x', ?)", [key]);
    expect((await remove(f.ctx, f.chat.id, { token: (await preview(f.ctx, f.chat.id)).token })).status).toBe(200);
    for (const [table, column] of [["mail_waits", "owner_id"], ["usage_records", "session_key"], ["terminal_sessions", "parent_session_key"], ["tool_grants", "created_by_session"]]) {
      expect([table, f.ctx.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(key)]).toEqual([table, { n: 0 }]);
    }
    // The spend stays counted.
    expect(f.ctx.db.query("SELECT COUNT(*) AS n FROM usage_records WHERE id = 'u17'").get()).toEqual({ n: 1 });
  });

  const triggers = (ctx: AppContext) => ctx.db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_cdw_%'").all();

  /** Deletes the chat after it created `paths`, and says which are still there. */
  const survivors = async (f: Awaited<ReturnType<typeof fixture>>, paths: string[]) => {
    const shown = await preview(f.ctx, f.chat.id);
    expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    return paths.filter((p) => existsSync(p));
  };

  test("a file another chat is waiting for stays", async () => {
    const f = await fixture("20");
    const awaited = join(`${ROOT}/home`, "media", "w20", "nightly-export.csv");
    madeBy(f.ctx, f.chat.sessionKey, [awaited]);
    f.ctx.db.run(
      "INSERT INTO local_waits (id, session_key, kind, target, expires_at, created_at) VALUES ('l20', ?, 'file', ?, 'x', 'x')",
      [f.other.sessionKey, awaited],
    );
    expect(await survivors(f, [awaited])).toEqual([awaited]);
  });

  test("a script in the working folder of another chat stays", async () => {
    const f = await fixture("21");
    const folder = join(`${ROOT}/home`, "media", "work21");
    const script = join(folder, "run-nightly-report.sh");
    madeBy(f.ctx, f.chat.sessionKey, [script]);
    f.ctx.db.run("UPDATE topics SET project_path = ? WHERE id = ?", [folder, f.other.id]);
    expect(await survivors(f, [script])).toEqual([script]);
  });

  test("the context folder of another chat, and a project that is a whole owned folder, keep what is in them", async () => {
    const media = join(`${ROOT}/home`, "media");
    const f = await fixture("22");
    const ofAChat = join(f.ctx.CONTEXT_DIR, f.other.id, "their-own-notes.txt");
    const loose = join(media, "loose-report-22.txt");
    madeBy(f.ctx, f.chat.sessionKey, [ofAChat, loose]);
    f.ctx.db.run("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('p22', 'n', 'p22', ?, 'x', 'x')", [media]);
    try {
      expect(await survivors(f, [ofAChat, loose])).toEqual([ofAChat, loose]);
    } finally {
      f.ctx.db.run("DELETE FROM projects WHERE id = 'p22'");
    }
    // The folder that holds every owned one says nothing about them.
    const g = await fixture("23");
    const other = join(media, "loose-report-23.txt");
    madeBy(g.ctx, g.chat.sessionKey, [other]);
    g.ctx.db.run("UPDATE topics SET project_path = ? WHERE id = ?", [ROOT, g.other.id]);
    expect(await survivors(g, [other])).toEqual([]);
  });

  test("a script in the folder of a chat born as a sub-agent of this one stays", async () => {
    const f = await fixture("29");
    const folder = join(`${ROOT}/home`, "media", "child29");
    const script = join(folder, "run-the-child-report.sh");
    madeBy(f.ctx, f.chat.sessionKey, [script]);
    // The only place this child's working folder is written.
    f.ctx.db.run(
      "INSERT INTO subagents (id, parent_session_key, session_key, name, cwd, state, created_at, runtime) VALUES ('s29', ?, ?, 'n', ?, 'retired', 'x', 'claude-code')",
      [f.chat.sessionKey, f.child.sessionKey, folder],
    );
    expect(await survivors(f, [script])).toEqual([script]);
  });

  test("a file the machine starts on its own stays, and is listed with the reason", async () => {
    const f = await fixture("24");
    const started = join(`${ROOT}/home`, "media", "s24", "keep-the-mirror-running.sh");
    madeBy(f.ctx, f.chat.sessionKey, [started]);
    const plist = file(join(`${ROOT}/launch-agents`, "test.mirror.plist"),
      `<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>${started}</string></array></dict></plist>`);
    try {
      const shown = await preview(f.ctx, f.chat.id);
      expect(shown.listed.sharedFiles).toContainEqual(expect.objectContaining({ name: basename(started), reason: "startup" }));
      expect(shown.files).not.toContain(basename(started));
      expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
      expect(existsSync(started)).toBe(true);
    } finally {
      rmSync(plist);
    }
  });

  /** A job as the channel engine stores it (`services/channels/src/cron.rs`). */
  const jobRunning = (argv: string[]) => ({
    id: "j1", name: "report", paused: false, schedule: { kind: "cron", expr: "0 9 * * *" }, run: { kind: "command", argv }, deliver: null,
  });

  test("a script a scheduled job of the channel engine runs stays, one it does not name goes", async () => {
    const f = await fixture("30");
    const [used, loose, good] = ["send-the-daily-report.sh", "try-the-report-once.sh", "send-the-weekly-report.sh"]
      .map((name) => join(`${ROOT}/home`, "media", "s30", name)) as [string, string, string];
    madeBy(f.ctx, f.chat.sessionKey, [used, loose, good]);
    const jobs = [
      file(join(`${ROOT}/channels`, "jobs.json"), JSON.stringify([jobRunning(["/bin/sh", used])])),
      // What the engine runs when it refuses `jobs.json`.
      file(join(`${ROOT}/channels`, "jobs.last-good.json"), JSON.stringify([jobRunning(["/bin/sh", good])])),
    ];
    try {
      // Archiving sends the chat's evidence folder to the Trash, with what the deletion keeps in it.
      const evidenceGone: string[] = [];
      onChatArchived(f.ctx.db, (id) => evidenceGone.push(id));
      const shown = await preview(f.ctx, f.chat.id);
      for (const kept of [used, good]) {
        expect(shown.listed.sharedFiles).toContainEqual(expect.objectContaining({ name: basename(kept), reason: "startup" }));
        expect(shown.files).not.toContain(basename(kept));
      }
      expect(shown.files).toContain(basename(loose));
      expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
      expect([used, loose, good].map((p) => existsSync(p))).toEqual([true, false, true]);
      expect(evidenceGone).toEqual([]);
    } finally {
      for (const path of jobs) rmSync(path);
    }
  });

  test.each([["cut short", '[{"id":"j1","run":{"kind":"comm'], ["not a list", "{}"]])("with the scheduled jobs %s nothing goes", async (_, broken) => {
    const f = await fixture(broken.length > 2 ? "31" : "32");
    const script = join(`${ROOT}/home`, "media", "s31", "send-the-daily-report.sh");
    madeBy(f.ctx, f.chat.sessionKey, [script]);
    const shown = await preview(f.ctx, f.chat.id);
    const jobs = file(join(`${ROOT}/channels`, "jobs.json"), broken);
    try {
      const outcome = await remove(f.ctx, f.chat.id, { token: shown.token, cards: [{ storeId: f.store, file: "born.md" }] });
      expect(outcome.body.failures).toEqual([expect.objectContaining({ part: "files", detail: expect.stringContaining("jobs.json") })]);
      expect(outcome.body.remaining).toEqual(["memoryCards", "transcript", "memory", "search", "database"]);
      expect([script, f.mine, f.topicMemory, f.born, ...f.transcripts].filter((p) => !existsSync(p))).toEqual([]);
    } finally {
      rmSync(jobs);
    }
  });

  test("the evidence of the chat goes, whoever made it, and what others use of it stays", async () => {
    const f = await fixture("33");
    const media = join(`${ROOT}/home`, "media");
    const evidence = join(media, "chat-evidence", f.chat.id);
    const attachments = join(media, "chat-attachments", f.chat.id);
    // No message says who made them: a command did.
    const going = [join(evidence, "frames", "photo-from-a-command.png"), join(attachments, "photo-of-an-archived-chat.png")].map((p) => file(p));
    const [used, cited, theirs] = [join(evidence, "send-the-evidence-report.sh"), join(evidence, "cited-elsewhere.png"), join(media, "chat-evidence", f.other.id, "theirs.png")]
      .map((p) => file(p)) as [string, string, string];
    // Naming the folder of every chat's evidence says nothing about this one's.
    f.ctx.appendLocalMessage(f.other.sessionKey, "user", `the evidence is in ${join(media, "chat-evidence")}/<chat id>, ls ${media}/*.webm ${media}/chat-evidence/*/*.png`);
    f.ctx.appendLocalMessage(f.other.sessionKey, "user", `see ${cited}`);
    const jobs = file(join(`${ROOT}/channels`, "jobs.json"), JSON.stringify([jobRunning(["/bin/sh", used])]));
    try {
      const shown = await preview(f.ctx, f.chat.id);
      expect(shown.files).toEqual(expect.arrayContaining(going.map((p) => basename(p))));
      expect(shown.listed.sharedFiles).toContainEqual(expect.objectContaining({ name: basename(used), reason: "startup" }));
      expect(shown.sharedFiles).toContain(basename(cited));
      expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
      expect([...going, join(evidence, "frames"), attachments].filter((p) => existsSync(p))).toEqual([]);
      expect([used, cited, theirs].filter((p) => !existsSync(p))).toEqual([]);
    } finally {
      // The database is shared: its pattern would keep the files of the next cases.
      f.ctx.db.run("DELETE FROM messages WHERE session_key = ?", [f.other.sessionKey]);
      rmSync(jobs);
    }
  });

  test("a pattern that begins like this chat's evidence folder keeps what is in it", async () => {
    const f = await fixture("34");
    const evidence = join(`${ROOT}/home`, "media", "chat-evidence");
    const photo = file(join(evidence, f.chat.id, "photo-named-by-a-pattern.png"));
    f.ctx.appendLocalMessage(f.other.sessionKey, "user", `open ${evidence}/${f.chat.id.slice(0, 5)}*/`);
    expect(await survivors(f, [photo])).toEqual([photo]);
    // The database is shared: this pattern would keep the evidence of the next cases.
    f.ctx.db.run("DELETE FROM messages WHERE session_key = ?", [f.other.sessionKey]);
  });

  test("a job that runs through every evidence folder keeps the script in this one", async () => {
    const f = await fixture("35");
    const evidence = join(`${ROOT}/home`, "media", "chat-evidence");
    const script = file(join(evidence, f.chat.id, "run.sh"));
    const jobs = file(join(`${ROOT}/channels`, "jobs.json"), JSON.stringify([jobRunning(["/bin/sh", "-c", `for s in ${evidence}/*/run.sh; do sh $s; done`])]));
    try {
      expect(await survivors(f, [script])).toEqual([script]);
    } finally {
      rmSync(jobs);
    }
  });

  test("an evidence folder that is a link leaves what it leads to", async () => {
    const f = await fixture("36");
    const evidence = join(`${ROOT}/home`, "media", "chat-evidence");
    const theirs = file(join(evidence, f.other.id, "photo-behind-a-link.png"));
    symlinkSync(join(evidence, f.other.id), join(evidence, f.chat.id));
    expect(await survivors(f, [theirs])).toEqual([theirs]);
  });

  test("an attachment cited by the name the person sees stays", async () => {
    const f = await fixture("25");
    const attached = file(join(f.ctx.UPLOADS_DIR, "1700000000000-quarterly-budget.xlsx"));
    f.ctx.appendLocalMessage(f.chat.sessionKey, "user", `[Attached file: ${attached}]`);
    f.ctx.appendLocalMessage(f.other.sessionKey, "user", "the numbers are in quarterly-budget.xlsx");
    expect(await survivors(f, [attached])).toEqual([attached]);
  });

  test("a table born tomorrow is read, and watched while a deletion runs", async () => {
    const f = await fixture("26");
    const media = join(`${ROOT}/home`, "media", "n26");
    const [named, first, second] = ["named-in-a-new-table.txt", "first-of-new-pair.txt", "second-of-new-pair.txt"].map((n) => join(media, n));
    madeBy(f.ctx, f.chat.sessionKey, [named!, first!, second!]);
    f.ctx.db.run("CREATE TABLE born_tomorrow (id TEXT PRIMARY KEY, said TEXT)");
    const bin = join(ROOT, "bin-26");
    mkdirSync(bin, { recursive: true });
    let spared = "";
    setDeleteChatTrashForTests(async (path) => {
      if (!spared && (path === first || path === second)) {
        spared = path === first ? second! : first!;
        f.ctx.db.run("INSERT INTO born_tomorrow VALUES ('b', ?)", [spared]);
      }
      renameSync(path, join(bin, `${Date.now()}-${Math.random()}-${basename(path)}`));
      return { ok: true };
    });
    try {
      f.ctx.db.run("INSERT INTO born_tomorrow VALUES ('a', 'see named-in-a-new-table.txt')");
      const left = await survivors(f, [named!, first!, second!]);
      expect(left.sort()).toEqual([named!, spared].sort());
      expect(triggers(f.ctx)).toEqual([]);
    } finally {
      setDeleteChatTrashForTests(null);
      f.ctx.db.run("DROP TABLE born_tomorrow");
    }
  });

  test("a watch left on by a server that died is cleared at boot", async () => {
    const f = await fixture("27");
    beginWatch(f.ctx.db);
    f.ctx.appendLocalMessage(f.other.sessionKey, "user", "written after the crash");
    expect(triggers(f.ctx).length).toBeGreaterThan(0);
    createTopicsRouter(f.ctx);
    expect(triggers(f.ctx)).toEqual([]);
    for (const table of ["chat_deletion_watch", "chat_deletion_touched"]) {
      expect(f.ctx.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  });

  test("a link to nowhere is left and said, and does not stop the deletion", async () => {
    const f = await fixture("28");
    const folder = join(f.ctx.CONTEXT_DIR, f.chat.id);
    mkdirSync(folder, { recursive: true });
    try {
      symlinkSync(join(ROOT, "nowhere-28"), join(folder, "gone-target.txt"));
    } catch (err) {
      // Windows without the right to make links: nothing to prove here.
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    setDeleteChatTrashForTests(async (path) => {
      if (!existsSync(path)) return { ok: false, error: "no such file" };
      rmSync(path, { recursive: true });
      return { ok: true };
    });
    try {
      const shown = await preview(f.ctx, f.chat.id);
      expect(shown.listed.sharedFiles).toContainEqual(expect.objectContaining({ name: "gone-target.txt", reason: "brokenLink" }));
      expect((await remove(f.ctx, f.chat.id, { token: shown.token })).status).toBe(200);
    } finally {
      setDeleteChatTrashForTests(null);
    }
  });
});
