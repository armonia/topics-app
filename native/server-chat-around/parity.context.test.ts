/**
 * @covers RUSTSRV-05
 * `src/utils.rs` against `server/utils.ts`: the same database, the same inputs,
 * both sides run. Writes go to two copies of the database and the rows are compared.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.context.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase } from "../../scripts/lib/db/db";
import type { AppContext, Topic } from "../../server/types";
import { createAppContext, timingSafeEqualStr } from "../../server/utils";
import { startDriver } from "./driver";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-context-")));
const home = join(root, "home");
const envKeys = ["DATA_DIR", "TOPICS_DATA_DIR", "APP_DATA_DIR", "TOPICS_HOME", "HOME", "SESSIONS_DIR", "NODE_ENV"] as const;
const previous = new Map(envKeys.map((k) => [k, process.env[k]]));
let ctx: AppContext;
let driver: ReturnType<typeof startDriver>;
let dbFile: string;
let roots: { uploads: string; context: string; appData: string[]; sessions: string; home: string };
let copies = 0;

async function rust(fn: string, ...args: unknown[]): Promise<unknown> {
  const answer = await driver.ask("context", fn, ...args);
  if (answer.err !== undefined) throw new Error(answer.err);
  return answer.ok;
}
const wire = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));
const copyDb = () => {
  const file = join(root, `copy-${copies++}.db`);
  ctx.db.query("VACUUM INTO ?").run(file);
  return file;
};
const dumpBun = (sql: string) => ctx.db.query(sql).values() as unknown[];

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const C = "cccccccc-0000-0000-0000-000000000003";
const topic = (id: string, over: Partial<Topic> = {}): Topic => ({
  id, name: `Chat ${id.slice(0, 2)}`, slug: id.slice(0, 2), parentId: null, links: [], sessionKey: `topic:${id.slice(0, 8)}`,
  color: "#aabbcc", icon: "chat", createdAt: "2026-01-02T03:04:05.006Z", updatedAt: "2026-01-02T03:04:05.006Z", archived: false, ...over,
});
const full = topic(B, {
  parentId: A, links: [A], systemPrompt: "be brief", projectPath: "/p/one", sortOrder: 7, autonomyLevel: "ask", provider: "x", model: "m",
  topicsRouting: false, effort: "high", fastMode: true, muted: true, initialMessage: "hi", standalone: true, listed: true, mcpPolicy: "bridge-only",
  browserState: { url: "https://example.com/", contextId: B, lastActiveAt: 1700000000000 } as Topic["browserState"],
  contextFiles: ["/f/a", "/f/b"], pinnedMessages: ["m1"], disabledContextSources: ["s"],
});

beforeAll(() => {
  closeDatabase();
  for (const dir of [home, join(root, "public")]) mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    HOME: home, DATA_DIR: join(root, "data"), TOPICS_DATA_DIR: join(root, "state"), APP_DATA_DIR: join(root, "appdata"),
    TOPICS_HOME: join(root, "topics-home"), SESSIONS_DIR: join(root, "sessions"), NODE_ENV: "production",
  });
  ctx = createAppContext(join(import.meta.dir, "../.."));
  dbFile = (ctx.db as unknown as { filename: string }).filename;
  roots = { uploads: ctx.UPLOADS_DIR, context: ctx.CONTEXT_DIR, appData: [join(root, "appdata"), join(root, "topics-home")], sessions: ctx.SESSIONS_DIR, home };
  ctx.saveSingleTopic(topic(A));
  ctx.saveSingleTopic(full);
  ctx.saveSingleTopic(topic(C, { archived: true, systemPrompt: "old" }));
  const now = "2026-01-02T03:04:05.006Z";
  ctx.db.query("INSERT INTO chat_forks (session_key, parent_topic_id, parent_name, fork_point_message_id, runtime, created_at) VALUES (?,?,?,?,?,?)").run("topic:bbbbbbbb", A, "Chat aa", "m0", "db-history", now);
  ctx.db.query("INSERT INTO chat_tool_limits (session_key, tools, created_at) VALUES (?,?,?)").run("topic:aaaaaaaa", JSON.stringify(["Read"]), now);
  ctx.appendLocalMessage("topic:aaaaaaaa", "user", "find the needle_1 here 100%");
  ctx.appendLocalMessage("topic:aaaaaaaa", "assistant", "no Needle here");
  mkdirSync(ctx.SESSIONS_DIR, { recursive: true });
  writeFileSync(join(ctx.SESSIONS_DIR, "sessions.json"), JSON.stringify({
    "topic:bbbbbbbb": { sessionId: "s-1" }, "topic:aaaaaaaa": { sessionId: "../x" }, "topic:nobody": { sessionId: "s-1" }, other: null,
  }));
  writeFileSync(join(ctx.SESSIONS_DIR, "s-1.jsonl"), [
    "null", "{broken", JSON.stringify({ type: "message", timestamp: "t", message: { role: "user", content: "an old NEEDLE" } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "needle two" }, { type: "tool" }, { type: "text", text: 3 }, null] } }),
    JSON.stringify({ type: "message", message: { role: "system", content: "needle" } }),
  ].join("\n"));
  driver = startDriver();
});

afterAll(() => {
  driver?.stop();
  closeDatabase();
  for (const [k, v] of previous) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});

test("strings: compare, slug, route, error body, mime", async () => {
  for (const [a, b] of [["abc", "abc"], ["abc", "abd"], ["a", "ab"], ["é", "é"], ["", ""]]) {
    expect(await rust("timingSafeEqual", a, b)).toBe(timingSafeEqualStr(a!, b!));
  }
  for (const name of ["Hello World", "  Città — Nuova!  ", "!!!", "", "a_b.c", "ΟΔΟΣ x1", "İstanbul K", "--x--"]) {
    expect(await rust("slugify", name)).toBe(ctx.slugify(name));
  }
  const routes = [["/a/b", "/a/:x"], ["/a/%20%C3%A9", "/a/:x"], ["/a/b/c", "/a/:x"], ["/a/", "/a/:x"], ["/b/1", "/a/:x"], ["/a/%2F", "/a/:x"]];
  for (const [p, pattern] of routes) expect(await rust("matchRoute", p, pattern)).toEqual(wire(ctx.matchRoute(p!, pattern!)));
  for (const bad of ["/a/%", "/a/%zz", "/a/%C3", "/a/%ED%A0%80", "/a/%C3é"]) {
    expect(() => ctx.matchRoute(bad, "/a/:x")).toThrow();
    await expect(rust("matchRoute", bad, "/a/:x")).rejects.toThrow("URI error");
  }
  expect((await rust("uploadMimes") as string[]).sort()).toEqual([...ctx.ALLOWED_UPLOAD_MIMES].sort());
  expect(await rust("errorBody", "no")).toBe(await ctx.errorResponse(400, "no", { log: false }).text());
  expect(await rust("errorBody", "no", { a: 1 })).toBe(await ctx.errorResponse(400, "no", { log: false, details: { a: 1 } }).text());
  for (const body of ['{"a":1}', "nope", "", "[1,null]"]) {
    expect(await rust("readJson", body)).toEqual(wire(await ctx.readJSON(new Request("http://x", { method: "POST", body }))));
  }
  for (const file of ["a.png", "a.JPG", "x/y.Md", "a.tar.gz", ".png", "noext", "a.", "..", "a.js", "a.json", "a.html", "a.svg", "d.x/file", "a.docx", "dir.pdf/"]) {
    expect(await rust("mime", file), file).toBe(ctx.getMimeType(file));
  }
});

test("paths: the boundary, symlinks and the secrets folder included", async () => {
  const base = join(root, "appdata");
  const outside = join(root, "outside");
  for (const dir of [join(base, "media"), outside, join(base, ".topics-secrets"), ctx.UPLOADS_DIR, join(home, "p")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(outside, "o.png"), "x");
  writeFileSync(join(base, "media/m.png"), "x");
  symlinkSync(outside, join(base, "media/out"));
  symlinkSync(join(root, "gone"), join(base, "media/dangling"));
  symlinkSync(join(base, ".topics-secrets"), join(ctx.UPLOADS_DIR, "s"));
  const inputs = [
    "", "~", "~/p", join(base, "media/m.png"), join(base, "media/new/deep.png"), join(base, "media/../media/m.png"), join(base, "media/out/o.png"),
    join(base, "media/dangling/x"), join(base, ".topics-secrets/k"), join(base, ".TOPICS-SECRETS"), join(ctx.UPLOADS_DIR, "s/k"), join(ctx.UPLOADS_DIR, "u.png"),
    join(outside, "o.png"), `${base}-sibling/x`, join(base, "media/m.png/under"), "relative/x", "/",
  ];
  // Bun checks containment on the path as written: the link out of `media` passes.
  expect(ctx.isPathAllowed(join(base, "media/out/o.png"))).toBe(true);
  for (const input of inputs) {
    expect(await rust("isPathAllowed", input, roots), input).toBe(ctx.isPathAllowed(input));
  }
});

test("project paths: only inside a known folder, the worktree first", async () => {
  const project = join(root, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  symlinkSync(join(root, "outside"), join(project, "out"));
  ctx.projectStore.create({ name: "P", slug: "p", path: project });
  const known = [project];
  for (const input of [project, join(project, "src"), join(project, "new/file"), join(project, "out/o.png"), root, "", "~/nope", join(project, ".topics-secrets")]) {
    expect(await rust("projectPath", input, known, home), input).toBe(ctx.resolveProjectPath(input));
  }
  for (const t of [{ projectPath: project }, { worktreeId: "missing", projectPath: project }, { projectPath: root }, {}, null]) {
    expect(await rust("topicCwd", t, known, home)).toBe(ctx.resolveTopicCwd(t as Topic | null));
  }
});

test("new media files since an instant", async () => {
  const media = join(root, "appdata/media");
  mkdirSync(join(media, "browser"), { recursive: true });
  mkdirSync(join(media, "folder.png"), { recursive: true });
  for (const name of ["b.png", "a.pdf", "c.txt", "browser/z.webm", "old.mp3"]) writeFileSync(join(media, name), "x");
  utimesSync(join(media, "old.mp3"), 1000, 1000);
  for (const since of [0, 2_000_000, Date.now() + 100_000]) {
    const bun = await ctx.findNewMediaFiles(since);
    expect((await rust("newMedia", since, roots) as string[]).sort()).toEqual([...bun].sort());
  }
});

test("topics: each one, every list shape, the counts", async () => {
  for (const filter of [undefined, { archived: false }, { archived: true }, { archived: false, listShape: true }, { archived: true, listShape: true }, { listShape: true }]) {
    const bun = ctx.loadTopics(filter);
    expect(JSON.stringify(await rust("loadTopics", dbFile, filter ?? {})), JSON.stringify(filter)).toBe(JSON.stringify(bun));
  }
  for (const id of [A, B, C, "none"]) expect(JSON.stringify(await rust("topicById", dbFile, id))).toBe(JSON.stringify(ctx.getTopicById(id)));
  expect(await rust("topicBySession", dbFile, "topic:bbbbbbbb")).toEqual(wire(ctx.getTopicBySessionKey("topic:bbbbbbbb")));
  expect(await rust("countTopics", dbFile)).toBe(ctx.countTopics());
  expect(await rust("idsInProject", dbFile, "/p/one")).toEqual(ctx.topicIdsInProject("/p/one"));
});

const TABLES = ["topics", "topic_links", "topic_context_files", "topic_pinned_messages", "topic_disabled_sources", "unread"].map((t) => `SELECT * FROM ${t} ORDER BY 1, 2`);
const sameRows = async (copy: string) => {
  for (const sql of TABLES) expect(await rust("dump", copy, sql), sql).toEqual(wire(dumpBun(sql)));
};

test("topics: writes leave the same rows, and fail alike", async () => {
  const copy = copyDb();
  const listed = ctx.loadTopics({ archived: false, listShape: true }).topics[B]!;
  for (const t of [{ ...listed, name: "renamed", links: [] }, topic("dddddddd-4", { topicsRouting: null, sortOrder: undefined }), { ...full, systemPrompt: "" }]) {
    ctx.saveSingleTopic(t as Topic);
    await rust("saveTopic", copy, t);
  }
  const broken = { ...topic("eeeeeeee-5"), name: undefined };
  expect(() => ctx.saveSingleTopic(broken as unknown as Topic)).toThrow();
  await expect(rust("saveTopic", copy, wire(broken))).rejects.toThrow();
  ctx.setTopicBrowserState(A, { url: "u" } as Topic["browserState"]);
  await rust("browserState", copy, A, { url: "u" });
  ctx.setTopicBrowserState(B, null);
  await rust("browserState", copy, B, null);
  const touched = ctx.touchTopicActivity(A, "2027-01-01T00:00:00.000Z");
  expect(await rust("touch", copy, A, "2027-01-01T00:00:00.000Z")).toEqual(wire(touched));
  expect(await rust("touch", copy, "none", "x")).toBeNull();
  await sameRows(copy);
});

test("unread: load, save, bump, entries", async () => {
  const copy = copyDb();
  const entry = (n: number) => ({ lastReadAt: "2026-01-01T00:00:00.000Z", unreadCount: n });
  ctx.saveUnread({ [A]: entry(2), [B]: entry(0) });
  await rust("saveUnread", copy, { [A]: entry(2), [B]: entry(0) });
  await sameRows(copy);
  ctx.saveUnread({ [B]: entry(4) });
  await rust("saveUnread", copy, { [B]: entry(4) });
  ctx.saveUnreadEntries({ [C]: entry(1), [B]: entry(9) });
  await rust("saveUnreadEntries", copy, { [C]: entry(1), [B]: entry(9) });
  expect(await rust("bumpUnread", copy, B, 0)).toBe(ctx.bumpUnread(B));
  await sameRows(copy);
  expect(await rust("loadUnread", copy)).toEqual(wire(ctx.loadUnread()));
  expect(() => ctx.saveUnread({ unknown: entry(1) })).toThrow();
  await expect(rust("saveUnread", copy, { unknown: entry(1) })).rejects.toThrow();
});

test("the media line lands on the named or the last answer", async () => {
  const copy = copyDb();
  const messages = "SELECT id, content FROM messages ORDER BY id";
  ctx.updateLastMessageWithMedia("topic:aaaaaaaa", ["/m/a.png", "/m/b.png"]);
  await rust("lastMedia", copy, "topic:aaaaaaaa", ["/m/a.png", "/m/b.png"]);
  ctx.updateLastMessageWithMedia("topic:aaaaaaaa", ["/m/c.png"], { rowId: "none" });
  await rust("lastMedia", copy, "topic:aaaaaaaa", ["/m/c.png"], "none");
  expect(await rust("dump", copy, messages)).toEqual(wire(dumpBun(messages)));
});

test("transcript search: rows first, then the old files", async () => {
  for (const [query, limit] of [["needle", 50], ["NEEDLE", 1], ["needle", 2], ["needle", -1], ["needle_1", 50], ["100%", 50], ["%", 50], ["nothing", 50], ["needle two", 50]] as const) {
    const bun = ctx.searchTranscripts(query, limit);
    expect(await rust("search", dbFile, roots, query, limit), `${query} ${limit}`).toEqual(wire(bun));
  }
});

test("the parent that is gone", async () => {
  const copy = copyDb();
  for (const db of [ctx.db, new Database(copy)]) {
    db.run("PRAGMA foreign_keys = OFF");
    db.query("UPDATE topics SET parent_id = 'gone' WHERE id = ?").run(A);
    db.run("PRAGMA foreign_keys = ON");
    if (db !== ctx.db) db.close();
  }
  expect(await rust("heal", copy)).toBe(1);
});

describe("fan-out: who receives, with which words", () => {
  const sockets = [
    { id: "owner", deviceId: null, focusedTopicId: "t1" },
    { id: "device", deviceId: "d1", principal: { confined: false }, openTopicIds: ["t2"], focusedTopicId: null },
    { id: "guest", deviceId: "d2", principal: { confined: true }, grants: ["t1"], focusedTopicId: "t1" },
    { id: "guest2", deviceId: "d3", principal: null, grants: ["t2"], openTopicIds: ["t1"], focusedTopicId: null },
    { id: "closed", deviceId: null, focusedTopicId: "t1", open: false },
  ];
  let log: [number, string][] = [];
  let live: Array<{ data: unknown; readyState: number }> = [];
  beforeAll(() => {
    ctx.wsClients.clear();
    live = sockets.map((s, i) => {
      const ws = {
        data: { ...s, lastPong: 0, openTopicIds: s.openTopicIds ? new Set(s.openTopicIds) : undefined },
        readyState: (s as { open?: boolean }).open === false ? 3 : 1,
        send(payload: string) { log.push([i, String(payload)]); return 1; },
        close() {},
      };
      ctx.wsClients.add(ws as never);
      ctx.deviceSockets.add(ws as never);
      return ws;
    });
    const granted = (data: unknown, id: unknown) => !!(data as { grants?: string[] }).grants?.includes(id as string);
    ctx.setGuestBroadcastFilter({
      mayReceiveFrame: (data, m) => !String((m as { type?: string }).type).startsWith("auth:") && granted(data, (m as { topicId?: string }).topicId),
      mayReadTopic: granted,
    });
  });
  const same = async (bun: () => void, fn: string, ...args: unknown[]) => {
    log = [];
    bun();
    expect(await rust(fn, sockets, ...args), `${fn} ${JSON.stringify(args)}`).toEqual(log as unknown);
  };

  test("every door", async () => {
    const frames = [
      { type: "auth:pair-requested", requestId: "r", topicId: "t1" },
      { type: "message:new", topicId: "t1", message: { content: "x" } },
      { type: "stream:content", topicId: "t1", content: "x" },
      { type: "stream:content_chunk", topicId: "t2", content: "x" },
      { type: "stream:content_chunk", topicId: "t1", content: "x" },
      { type: "message:media", topicId: "t2", media: [] },
      { type: "task:updated", task: { id: "k", status: "todo" } },
    ] as never[];
    for (const f of frames) {
      await same(() => ctx.broadcast(f), "broadcast", f);
      await same(() => ctx.broadcast(f, live[0] as never), "broadcast", f, 0);
      await same(() => ctx.broadcastToAll(f), "broadcastToAll", f);
      await same(() => ctx.broadcastToTopic("t1", f), "broadcastToTopic", "t1", f);
      await same(() => ctx.broadcastToTopicSubscribers("t1", f), "broadcastToTopicSubscribers", "t1", f);
      await same(() => ctx.broadcastToTopicSubscribers("t2", f, live[1] as never), "broadcastToTopicSubscribers", "t2", f, 1);
      await same(() => ctx.sendToDevice("d2", f), "sendToDevice", "d2", f);
    }
    expect(await rust("deviceSockets", sockets, "d1")).toEqual([1]);
    expect(ctx.closeDeviceSockets("d1")).toBe(1);
  });

  test("a project row: the row or its retraction", async () => {
    const project = { id: "p1", name: "P", slug: "p", path: "/p", ownerPersonId: null, orgId: null, incognito: false } as never;
    await same(() => ctx.broadcastProject("project:updated", project), "broadcastProject", "project:updated", project);
    const icon = { type: "project:icon", path: "/p", topicId: "t1" };
    await same(() => ctx.broadcastToProjectViewers(icon as never, project), "broadcastToProjectViewers", icon, project);
  });
});
