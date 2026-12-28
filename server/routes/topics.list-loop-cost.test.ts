/**
 * THE TOPICS ROUTES DO NOT BUILD WHAT THEY DO NOT SEND.
 *
 * `[LAG]` 16/12/2026, after the wake-up: `topicsRouter@server/routes/topics.ts:451`
 * over `loadTopics` was the heaviest profile, 7.1 s over the 11 real stalls
 * (16:57, 17:06, 17:08, 17:29, 18:02). Four costs, each cured at its root:
 *
 *  1. `GET /api/topics?archived=1` dropped the prompt of every archived topic
 *     with `const { systemPrompt, ...rest }`, and `systemPrompt` was a LAZY
 *     getter: one query per row into the prompt's overflow pages. The list now
 *     comes from `loadTopics({ listShape: true })`, which sets `hasSystemPrompt`
 *     from the row header and has no getter to call.
 *  2. `GET /api/topics` (the live ~20 rows) read and grouped the links, files,
 *     pins, forks and sub-agents of the WHOLE archive. It now reads the
 *     relations of the live half only.
 *  3. `POST /api/topics` and the resume of a CLI session built every topic to
 *     count them for `sortOrder`. Now a COUNT.
 *  4. `POST /api/topics/bulk-archive` built every topic to keep one project's.
 *     Now the project's ids on `idx_topics_project_path`, read one by one.
 *
 * Mutations: put `loadTopics()` back in POST or bulk-archive and the throwing
 * stub fails them; drop `listShape` from the route or from `rowToTopic` and the
 * getter test fails; drop the live-half relation reads and the live list costs
 * as much as scanning the archive's relations.
 *
 * @covers DBSLOW-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { createTopicsRouter } from "./topics";
import { recordProcesses, startedOf } from "../lib/chat-processes";
import type { Topic, TopicsFilter } from "../types";

const ROOT = testTmpDir("topics-list-loop-cost");
beforeAll(() => setupTestDataDir(`${ROOT}/data`));
afterAll(() => cleanupTestDataDir(ROOT));

type Ctx = Awaited<ReturnType<typeof createTestAppContext>>;

function seed(ctx: Ctx, id: string, archived: boolean, extra: Partial<Topic> = {}): Topic {
  const now = new Date().toISOString();
  const topic = {
    id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`,
    color: "#5865f2", icon: "MessageSquare", createdAt: now, updatedAt: now, archived,
    ...extra,
  } as Topic;
  ctx.saveSingleTopic(topic);
  return topic;
}

async function call(router: ReturnType<typeof createTopicsRouter>, method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(`http://topics.test${path}`);
  const req = new Request(url.toString(), {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await router(req, url, url.pathname, method);
  if (!res) throw new Error(`no route for ${method} ${path}`);
  return res;
}

function minMs(run: () => unknown, times = 7): number {
  let best = Infinity;
  for (let i = 0; i < times; i++) {
    const t0 = performance.now();
    run();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

describe("the list shape", () => {
  test("GET /api/topics?archived=1 asks for the list shape, and no topic of it carries a lazy prompt", async () => {
    const ctx = await createTestAppContext();
    seed(ctx, "shape-arch-prompt", true, { systemPrompt: "you review. ".repeat(300) });
    seed(ctx, "shape-arch-bare", true);
    seed(ctx, "shape-live-prompt", false, { systemPrompt: "you plan." });
    const filters: Array<TopicsFilter | undefined> = [];
    const real = ctx.loadTopics;
    (ctx as unknown as { loadTopics: typeof real }).loadTopics = (filter) => { filters.push(filter); return real(filter); };
    const router = createTopicsRouter(ctx);

    const archived = (await (await call(router, "GET", "/api/topics?archived=1")).json()) as { topics: Record<string, Topic> };
    const live = (await (await call(router, "GET", "/api/topics")).json()) as { topics: Record<string, Topic> };
    expect(filters).toEqual([{ archived: true, listShape: true }, { archived: false, listShape: true }]);
    expect(archived.topics["shape-arch-prompt"]?.hasSystemPrompt).toBe(true);
    expect(archived.topics["shape-arch-prompt"]?.systemPrompt).toBeUndefined();
    expect(archived.topics["shape-arch-bare"]?.hasSystemPrompt).toBeUndefined();
    expect(live.topics["shape-live-prompt"]?.hasSystemPrompt).toBe(true);

    // No getter left to call: dropping the field reads nothing.
    for (const topic of Object.values(real({ archived: true, listShape: true }).topics)) {
      expect(Object.getOwnPropertyDescriptor(topic, "systemPrompt")).toBeUndefined();
      expect(topic.browserState).toBeUndefined();
    }
    // The full shape keeps its lazy prompt, read on demand.
    expect(real({ archived: true }).topics["shape-arch-prompt"]?.systemPrompt).toContain("you review.");
    // And the one topic still answers whole.
    const one = (await (await call(router, "GET", "/api/topics/shape-arch-prompt")).json()) as { topic?: Topic } & Topic;
    expect((one.topic ?? one).systemPrompt).toContain("you review.");
  });
});

describe("the live list reads the relations of the live half", () => {
  test("a live topic keeps its links, files, pins and sources; the archive's relations cost it nothing", async () => {
    const ctx = await createTestAppContext();
    seed(ctx, "rel-live-b", false);
    seed(ctx, "rel-live-a", false, {
      links: ["rel-live-b"], contextFiles: ["/a.md"], pinnedMessages: ["m1"], disabledContextSources: ["src-1"],
    } as Partial<Topic>);

    const ARCHIVED = 2000;
    const PER = 10;
    ctx.db.transaction(() => {
      const topic = ctx.db.prepare(`INSERT INTO topics (id, name, slug, session_key, color, icon, created_at, updated_at, archived) VALUES (?, ?, ?, ?, '#5865f2', 'MessageSquare', '2026-12-16', '2026-12-16', 1)`);
      const file = ctx.db.prepare(`INSERT INTO topic_context_files (topic_id, file_path) VALUES (?, ?)`);
      const pin = ctx.db.prepare(`INSERT INTO topic_pinned_messages (topic_id, message_id) VALUES (?, ?)`);
      for (let i = 0; i < ARCHIVED; i++) {
        const id = `rel-arch-${i}`;
        topic.run(id, id, id, `topic:${id}`);
        for (let k = 0; k < PER; k++) { file.run(id, `/f/${i}/${k}.md`); pin.run(id, `m-${i}-${k}`); }
      }
    })();

    const live = ctx.loadTopics({ archived: false, listShape: true }).topics;
    expect(live["rel-live-a"]?.links).toEqual(["rel-live-b"]);
    expect(live["rel-live-a"]?.contextFiles).toEqual(["/a.md"]);
    expect(live["rel-live-a"]?.pinnedMessages).toEqual(["m1"]);
    expect(live["rel-live-a"]?.disabledContextSources).toEqual(["src-1"]);
    expect(Object.keys(live).some((id) => id.startsWith("rel-arch-"))).toBe(false);
    // The archive still gets its own relations.
    expect(ctx.loadTopics({ archived: true, listShape: true }).topics["rel-arch-7"]?.contextFiles).toHaveLength(PER);

    // Before, the live list scanned both relation tables whole (40,000 rows):
    // it cost at least the scans below. Now it reads the live rows' only.
    const scan = minMs(() => {
      ctx.db.query(`SELECT topic_id, file_path FROM topic_context_files`).all();
      ctx.db.query(`SELECT topic_id, message_id FROM topic_pinned_messages`).all();
    });
    const liveList = minMs(() => ctx.loadTopics({ archived: false, listShape: true }));
    expect(liveList).toBeLessThan(scan / 2);
  });
});

describe("the routes that only needed a count or one project", () => {
  async function rig() {
    const ctx = await createTestAppContext();
    const broadcasts: Array<{ type: string; topic?: Topic }> = [];
    (ctx as unknown as { broadcastToAll: (m: unknown) => void }).broadcastToAll = (m) => { broadcasts.push(m as { type: string; topic?: Topic }); };
    seed(ctx, "count-p1-a", false, { projectPath: "/work/p1" });
    seed(ctx, "count-p1-b", true, { projectPath: "/work/p1" });
    seed(ctx, "count-p2-a", false, { projectPath: "/work/p2" });
    // Any build of the whole table on these paths is the regression.
    (ctx as unknown as { loadTopics: () => never }).loadTopics = () => { throw new Error("read every topic"); };
    return { ctx, broadcasts, router: createTopicsRouter(ctx) };
  }

  test("POST /api/topics gives the new topic the count as sortOrder, without building any", async () => {
    const h = await rig();
    const before = (h.ctx.db.query(`SELECT COUNT(*) AS n FROM topics`).get() as { n: number }).n;
    expect(h.ctx.countTopics()).toBe(before);
    const res = await call(h.router, "POST", "/api/topics", { name: "a new chat" });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Topic;
    expect(created.sortOrder).toBe(before);
    expect(h.ctx.getTopicById(created.id)?.name).toBe("a new chat");
    expect(h.ctx.countTopics()).toBe(before + 1);
  });

  test("bulk-archive archives one project's topics, reading only those", async () => {
    const h = await rig();
    // A fake process of one archived chat: archiving the project stops it too.
    const left = process.platform === "win32" ? null : Bun.spawn(["sleep", "300"]);
    if (left) recordProcesses("topic:count-p1-a", [{ pid: left.pid, started: (await startedOf(left.pid))!, keep: false }]);
    const res = await call(h.router, "POST", "/api/topics/bulk-archive", { projectPath: "/work/p1", archived: true });
    expect(res.status).toBe(200);
    expect(h.ctx.getTopicById("count-p1-a")?.archived).toBe(true);
    expect(h.ctx.getTopicById("count-p1-b")?.archived).toBe(true);
    expect(h.ctx.getTopicById("count-p2-a")?.archived).toBe(false);
    if (left) expect(await Promise.race([left.exited.then(() => "stopped"), Bun.sleep(5_000).then(() => "running")])).toBe("stopped");
    left?.kill("SIGKILL");
    expect(h.broadcasts.filter((m) => m.type === "topic:archived").map((m) => m.topic?.id).sort()).toEqual(["count-p1-a", "count-p1-b"]);
    // A project with no chats is archived with nothing to do; a projectPath that is not a string is refused.
    const none = await call(h.router, "POST", "/api/topics/bulk-archive", { projectPath: "/work/none", archived: true });
    expect(none.status).toBe(200);
    expect((await call(h.router, "POST", "/api/topics/bulk-archive", { projectPath: 7, archived: true })).status).toBe(400);
  });
});
