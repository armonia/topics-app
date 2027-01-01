/**
 * @covers RUSTSRV-05
 * `src/utils.rs` held to what the Bun server's `utils` answered
 * (`parity.context.cases.json`): the same inputs, on databases rebuilt from the
 * rows Bun's held at that point. The rows Rust writes are compared with Bun's.
 *
 *   cargo build --release --manifest-path native/server-chat-around/Cargo.toml
 *   bun test ./native/server-chat-around/parity.context.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver";
import { recordedCases } from "../recorded";
import { databaseWith } from "../chat-schema";

const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-context-")));
const home = join(root, "home");
let driver: ReturnType<typeof startDriver>;
let dbFile: string;
let roots: { uploads: string; context: string; appData: string[]; sessions: string; home: string };
let copies = 0;
const recorded = recordedCases(import.meta.path, { root });
/** A database holding the rows Bun's held at that point of the run. */
const recordedDb = (name: string) => {
  const file = join(root, `${name}-${copies++}.db`);
  databaseWith(file, recorded.take(`db ${name}`)).close();
  return file;
};

async function rust(fn: string, ...args: unknown[]): Promise<unknown> {
  const answer = await driver.ask("context", fn, ...args);
  if (answer.err !== undefined) throw new Error(answer.err);
  return answer.ok;
}
const wire = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

const A = "aaaaaaaa-0000-0000-0000-000000000001";
const B = "bbbbbbbb-0000-0000-0000-000000000002";
const C = "cccccccc-0000-0000-0000-000000000003";
type Topic = Record<string, unknown>;
const topic = (id: string, over: Topic = {}): Topic => ({
  id, name: `Chat ${id.slice(0, 2)}`, slug: id.slice(0, 2), parentId: null, links: [], sessionKey: `topic:${id.slice(0, 8)}`,
  color: "#aabbcc", icon: "chat", createdAt: "2026-01-02T03:04:05.006Z", updatedAt: "2026-01-02T03:04:05.006Z", archived: false, ...over,
});
const full = topic(B, {
  parentId: A, links: [A], systemPrompt: "be brief", projectPath: "/p/one", sortOrder: 7, autonomyLevel: "ask", provider: "x", model: "m",
  topicsRouting: false, effort: "high", fastMode: true, muted: true, initialMessage: "hi", standalone: true, listed: true, mcpPolicy: "bridge-only",
  browserState: { url: "https://example.com/", contextId: B, lastActiveAt: 1700000000000 },
  contextFiles: ["/f/a", "/f/b"], pinnedMessages: ["m1"], disabledContextSources: ["s"],
});

beforeAll(() => {
  mkdirSync(home, { recursive: true });
  roots = recorded.take("folders");
  dbFile = recordedDb("seed");
  mkdirSync(roots.sessions, { recursive: true });
  writeFileSync(join(roots.sessions, "sessions.json"), JSON.stringify({
    "topic:bbbbbbbb": { sessionId: "s-1" }, "topic:aaaaaaaa": { sessionId: "../x" }, "topic:nobody": { sessionId: "s-1" }, other: null,
  }));
  writeFileSync(join(roots.sessions, "s-1.jsonl"), [
    "null", "{broken", JSON.stringify({ type: "message", timestamp: "t", message: { role: "user", content: "an old NEEDLE" } }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "needle two" }, { type: "tool" }, { type: "text", text: 3 }, null] } }),
    JSON.stringify({ type: "message", message: { role: "system", content: "needle" } }),
  ].join("\n"));
  driver = startDriver();
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

test("strings: compare, slug, route, error body, mime", async () => {
  for (const [a, b] of [["abc", "abc"], ["abc", "abd"], ["a", "ab"], ["é", "é"], ["", ""]]) {
    expect(await rust("timingSafeEqual", a, b)).toBe(recorded.take("timingSafeEqual"));
  }
  for (const name of ["Hello World", "  Città — Nuova!  ", "!!!", "", "a_b.c", "ΟΔΟΣ x1", "İstanbul K", "--x--"]) {
    expect(await rust("slugify", name)).toBe(recorded.take("slugify"));
  }
  const routes = [["/a/b", "/a/:x"], ["/a/%20%C3%A9", "/a/:x"], ["/a/b/c", "/a/:x"], ["/a/", "/a/:x"], ["/b/1", "/a/:x"], ["/a/%2F", "/a/:x"]];
  for (const [p, pattern] of routes) expect(await rust("matchRoute", p, pattern)).toEqual(recorded.take("matchRoute"));
  for (const bad of ["/a/%", "/a/%zz", "/a/%C3", "/a/%ED%A0%80", "/a/%C3é"]) {
    expect(recorded.take("matchRoute throws")).toBe(true);
    await expect(rust("matchRoute", bad, "/a/:x")).rejects.toThrow("URI error");
  }
  expect((await rust("uploadMimes") as string[]).sort()).toEqual(recorded.take("uploadMimes"));
  expect(await rust("errorBody", "no")).toBe(recorded.take("errorBody"));
  expect(await rust("errorBody", "no", { a: 1 })).toBe(recorded.take("errorBody details"));
  for (const body of ['{"a":1}', "nope", "", "[1,null]"]) {
    expect(await rust("readJson", body)).toEqual(recorded.take("readJson"));
  }
  for (const file of ["a.png", "a.JPG", "x/y.Md", "a.tar.gz", ".png", "noext", "a.", "..", "a.js", "a.json", "a.html", "a.svg", "d.x/file", "a.docx", "dir.pdf/"]) {
    expect(await rust("mime", file), file).toBe(recorded.take("mime"));
  }
});

test("paths: the boundary, symlinks and the secrets folder included", async () => {
  const base = join(root, "appdata");
  const outside = join(root, "outside");
  for (const dir of [join(base, "media"), outside, join(base, ".topics-secrets"), roots.uploads, join(home, "p")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(outside, "o.png"), "x");
  writeFileSync(join(base, "media/m.png"), "x");
  symlinkSync(outside, join(base, "media/out"));
  symlinkSync(join(root, "gone"), join(base, "media/dangling"));
  symlinkSync(join(base, ".topics-secrets"), join(roots.uploads, "s"));
  const inputs = [
    "", "~", "~/p", join(base, "media/m.png"), join(base, "media/new/deep.png"), join(base, "media/../media/m.png"), join(base, "media/out/o.png"),
    join(base, "media/dangling/x"), join(base, ".topics-secrets/k"), join(base, ".TOPICS-SECRETS"), join(roots.uploads, "s/k"), join(roots.uploads, "u.png"),
    join(outside, "o.png"), `${base}-sibling/x`, join(base, "media/m.png/under"), "relative/x", "/",
  ];
  // Bun checks containment on the path as written: the link out of `media` passes.
  expect(recorded.take("link out of media")).toBe(true);
  for (const input of inputs) {
    expect(await rust("isPathAllowed", input, roots), input).toBe(recorded.take("isPathAllowed"));
  }
});

test("project paths: only inside a known folder, the worktree first", async () => {
  const project = join(root, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  symlinkSync(join(root, "outside"), join(project, "out"));
  const known = [project];
  for (const input of [project, join(project, "src"), join(project, "new/file"), join(project, "out/o.png"), root, "", "~/nope", join(project, ".topics-secrets")]) {
    expect(await rust("projectPath", input, known, home), input).toBe(recorded.take("projectPath"));
  }
  for (const t of [{ projectPath: project }, { worktreeId: "missing", projectPath: project }, { projectPath: root }, {}, null]) {
    expect(await rust("topicCwd", t, known, home)).toBe(recorded.take("topicCwd"));
  }
});

test("new media files since an instant", async () => {
  const media = join(root, "appdata/media");
  mkdirSync(join(media, "browser"), { recursive: true });
  mkdirSync(join(media, "folder.png"), { recursive: true });
  for (const name of ["b.png", "a.pdf", "c.txt", "browser/z.webm", "old.mp3"]) writeFileSync(join(media, name), "x");
  utimesSync(join(media, "old.mp3"), 1000, 1000);
  for (const since of [0, 2_000_000, Date.now() + 100_000]) {
    const bun = recorded.take("newMedia");
    expect((await rust("newMedia", since, roots) as string[]).sort()).toEqual(bun);
  }
});

test("topics: each one, every list shape, the counts", async () => {
  for (const filter of [undefined, { archived: false }, { archived: true }, { archived: false, listShape: true }, { archived: true, listShape: true }, { listShape: true }]) {
    const bun = recorded.take("loadTopics");
    expect(JSON.stringify(await rust("loadTopics", dbFile, filter ?? {})), JSON.stringify(filter)).toBe(bun);
  }
  for (const id of [A, B, C, "none"]) expect(JSON.stringify(await rust("topicById", dbFile, id))).toBe(recorded.take("topicById"));
  expect(await rust("topicBySession", dbFile, "topic:bbbbbbbb")).toEqual(recorded.take("topicBySession"));
  expect(await rust("countTopics", dbFile)).toBe(recorded.take("countTopics"));
  expect(await rust("idsInProject", dbFile, "/p/one")).toEqual(recorded.take("idsInProject"));
});

const TABLES = ["topics", "topic_links", "topic_context_files", "topic_pinned_messages", "topic_disabled_sources", "unread"].map((t) => `SELECT * FROM ${t} ORDER BY 1, 2`);
const sameRows = async (copy: string) => {
  for (const sql of TABLES) expect(await rust("dump", copy, sql), sql).toEqual(recorded.take(`rows ${sql}`));
};

test("topics: writes leave the same rows, and fail alike", async () => {
  const copy = recordedDb("writes");
  const listed = recorded.take("listed");
  for (const t of [{ ...listed, name: "renamed", links: [] }, topic("dddddddd-4", { topicsRouting: null, sortOrder: undefined }), { ...full, systemPrompt: "" }]) {
    await rust("saveTopic", copy, t);
  }
  const broken = { ...topic("eeeeeeee-5"), name: undefined };
  expect(recorded.take("save broken throws")).toBe(true);
  await expect(rust("saveTopic", copy, wire(broken))).rejects.toThrow();
  await rust("browserState", copy, A, { url: "u" });
  await rust("browserState", copy, B, null);
  const touched = recorded.take("touched");
  expect(await rust("touch", copy, A, "2027-01-01T00:00:00.000Z")).toEqual(touched);
  expect(await rust("touch", copy, "none", "x")).toBeNull();
  await sameRows(copy);
});

test("unread: load, save, bump, entries", async () => {
  const copy = recordedDb("unread");
  const entry = (n: number) => ({ lastReadAt: "2026-01-01T00:00:00.000Z", unreadCount: n });
  await rust("saveUnread", copy, { [A]: entry(2), [B]: entry(0) });
  await sameRows(copy);
  await rust("saveUnread", copy, { [B]: entry(4) });
  await rust("saveUnreadEntries", copy, { [C]: entry(1), [B]: entry(9) });
  expect(await rust("bumpUnread", copy, B, 0)).toBe(recorded.take("bumpUnread"));
  await sameRows(copy);
  expect(await rust("loadUnread", copy)).toEqual(recorded.take("loadUnread"));
  expect(recorded.take("saveUnread unknown throws")).toBe(true);
  await expect(rust("saveUnread", copy, { unknown: entry(1) })).rejects.toThrow();
});

test("the media line lands on the named or the last answer", async () => {
  const copy = recordedDb("media line");
  const messages = "SELECT id, content FROM messages ORDER BY id";
  await rust("lastMedia", copy, "topic:aaaaaaaa", ["/m/a.png", "/m/b.png"]);
  await rust("lastMedia", copy, "topic:aaaaaaaa", ["/m/c.png"], "none");
  expect(await rust("dump", copy, messages)).toEqual(recorded.take("media line rows"));
});

test("transcript search: rows first, then the old files", async () => {
  const searched = recordedDb("search");
  for (const [query, limit] of [["needle", 50], ["NEEDLE", 1], ["needle", 2], ["needle", -1], ["needle_1", 50], ["100%", 50], ["%", 50], ["nothing", 50], ["needle two", 50]] as const) {
    const bun = recorded.take("search");
    expect(await rust("search", searched, roots, query, limit), `${query} ${limit}`).toEqual(bun);
  }
});

test("the parent that is gone", async () => {
  const copy = recordedDb("parent gone");
  const db = new Database(copy);
  db.run("PRAGMA foreign_keys = OFF");
  db.query("UPDATE topics SET parent_id = 'gone' WHERE id = ?").run(A);
  db.run("PRAGMA foreign_keys = ON");
  db.close();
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
  const same = async (fn: string, ...args: unknown[]) => {
    const sent = recorded.take(`sent ${fn}`);
    expect(await rust(fn, sockets, ...args), `${fn} ${JSON.stringify(args)}`).toEqual(sent);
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
      await same("broadcast", f);
      await same("broadcast", f, 0);
      await same("broadcastToAll", f);
      await same("broadcastToTopic", "t1", f);
      await same("broadcastToTopicSubscribers", "t1", f);
      await same("broadcastToTopicSubscribers", "t2", f, 1);
      await same("sendToDevice", "d2", f);
    }
    expect(await rust("deviceSockets", sockets, "d1")).toEqual([1]);
    expect(recorded.take("closeDeviceSockets")).toBe(1);
  });

  test("a project row: the row or its retraction", async () => {
    const project = { id: "p1", name: "P", slug: "p", path: "/p", ownerPersonId: null, orgId: null, incognito: false } as never;
    await same("broadcastProject", "project:updated", project);
    const icon = { type: "project:icon", path: "/p", topicId: "t1" };
    await same("broadcastToProjectViewers", icon, project);
  });
});
