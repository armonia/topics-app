/**
 * No write may leave a chat with a looser EFFECTIVE policy than before unless a
 * verified person signed it, whichever road the write takes: the chat's own
 * PATCH, a move to another project, a change of the live projects around it, or
 * a bind nobody signed. Real routers on a real database.
 *
 * @covers PERSON-SIG-09, PERMPOL-01
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { KeyObject } from "node:crypto";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../integration/helpers";
import { setGlobalPolicy } from "../helpers/permission-policy-db";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../../server/lib/person-signature-test-support";
import { effectivePolicyForTopic, type PermissionPolicy } from "../../server/lib/permission-policy";
import { createProjectsRouter } from "../../server/routes/projects";
import { createTopicsRouter } from "../../server/routes/topics";
import { createTaskService } from "../../server/services/tasks";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import type { AppContext, RouteHandler, Topic } from "../../server/types";

// setupTestDataDir wants the path as testTmpDir gave it; projects want the real one (macOS symlinks /tmp).
const SANDBOX = testTmpDir("permission-widening");
const ROOT = realpathSync(SANDBOX);
const AGENT_TOKEN = "d".repeat(64);
let ctx: AppContext;
let topicsRouter: RouteHandler;
let projectsRouter: RouteHandler;
let key: KeyObject;
let seq = 0;

beforeAll(async () => {
  setupTestDataDir(join(SANDBOX, "data"));
  ctx = await createTestAppContext();
  topicsRouter = createTopicsRouter(ctx);
  projectsRouter = createProjectsRouter(ctx);
});
afterAll(() => cleanupTestDataDir(SANDBOX));
beforeEach(async () => {
  key = (await enrollTestKey()).privateKey;
  // Every case judges all chats: pinned to the tightest, the ones before cannot weigh in.
  ctx.db.run("UPDATE topics SET permission_policy = 'ask'");
  setGlobalPolicy(ctx.db as never, "review");
});
afterEach(() => { clearTestKey(); });

/** A real folder, optionally inside another one. */
function folder(parent = ROOT): string {
  const dir = join(parent, `dir-${++seq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function project(path: string, policy: PermissionPolicy | null): string {
  const slug = `p-${++seq}`;
  const { id } = ctx.projectStore.create({ name: slug, slug, path });
  ctx.db.prepare("UPDATE projects SET permission_policy = ? WHERE id = ?").run(policy, id);
  return id;
}

function chat(extra: Partial<Topic> = {}): Topic {
  const id = `wide-${++seq}`;
  const now = new Date().toISOString();
  const topic = {
    id, name: id, slug: id, parentId: null, links: [], sessionKey: `topic:${id}`, color: "#5865f2", icon: "MessageSquare",
    createdAt: now, updatedAt: now, archived: false, autonomyLevel: "auto-apply", permissionPolicy: null, ...extra,
  } as Topic;
  ctx.saveSingleTopic(topic);
  return topic;
}

const stored = (id: string) => ctx.db.prepare("SELECT autonomy_level, permission_policy, project_path FROM topics WHERE id = ?").get(id) as
  { autonomy_level: string; permission_policy: string | null; project_path: string | null };
const effective = (id: string) => effectivePolicyForTopic(ctx.db as never, stored(id));

async function send(router: RouteHandler, method: string, target: string, body: unknown, signed: boolean, headers: Record<string, string> = INTERFACE_MARK): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = await personRequest(method, target, { body, headers, ...(signed ? { key } : {}) });
  const res = await router(req, new URL(req.url), target, method);
  if (!res) throw new Error(`no route answered ${method} ${target}`);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

/** One road, set up so that taking it moves the chat from `from` to `to`. */
interface Road { topicId: string; take: (signed: boolean) => ReturnType<typeof send> }
type Setup = (from: PermissionPolicy, to: PermissionPolicy) => Road;

const roads: Record<string, Setup> = {
  "PATCH permissionPolicy null (back to the default)": (from, to) => {
    setGlobalPolicy(ctx.db as never, to);
    const t = chat({ permissionPolicy: from });
    return { topicId: t.id, take: (signed) => send(topicsRouter, "PATCH", `/api/topics/${t.id}`, { permissionPolicy: null }, signed) };
  },
  "PATCH projectPath": (from, to) => {
    const [a, b] = [folder(), folder()];
    project(a, from); project(b, to);
    const t = chat({ projectPath: a });
    return { topicId: t.id, take: (signed) => send(topicsRouter, "PATCH", `/api/topics/${t.id}`, { projectPath: b }, signed) };
  },
  "POST /api/topics/:id/move": (from, to) => {
    const [a, b] = [folder(), folder()];
    project(a, from); project(b, to);
    const t = chat({ projectPath: a });
    return { topicId: t.id, take: (signed) => send(topicsRouter, "POST", `/api/topics/${t.id}/move`, { projectPath: b }, signed) };
  },
  "POST /api/projects/:id/archive (the project around takes over)": (from, to) => {
    const outer = folder();
    const inner = folder(outer);
    project(outer, to);
    const id = project(inner, from);
    const t = chat({ projectPath: inner });
    return { topicId: t.id, take: (signed) => send(projectsRouter, "POST", `/api/projects/${id}/archive`, {}, signed) };
  },
  "POST /api/projects/:id/archive (the default takes over)": (from, to) => {
    setGlobalPolicy(ctx.db as never, to);
    const dir = folder();
    const id = project(dir, from);
    const t = chat({ projectPath: dir });
    return { topicId: t.id, take: (signed) => send(projectsRouter, "POST", `/api/projects/${id}/archive`, {}, signed) };
  },
  "POST /api/projects/:id/archive (only an archived chat loosens, like a card's)": (from, to) => {
    setGlobalPolicy(ctx.db as never, to);
    const dir = folder();
    const id = project(dir, from);
    const t = chat({ projectPath: dir, archived: true });
    return { topicId: t.id, take: (signed) => send(projectsRouter, "POST", `/api/projects/${id}/archive`, {}, signed) };
  },
  "DELETE /api/projects/:id": (from, to) => {
    setGlobalPolicy(ctx.db as never, to);
    const dir = folder();
    const id = project(dir, from);
    const t = chat({ projectPath: dir });
    return { topicId: t.id, take: (signed) => send(projectsRouter, "DELETE", `/api/projects/${id}`, undefined, signed) };
  },
  "POST /api/projects (a project inside another)": (from, to) => {
    setGlobalPolicy(ctx.db as never, to);
    const outer = folder();
    const inner = folder(outer);
    project(outer, from);
    const t = chat({ projectPath: inner });
    const slug = `new-${++seq}`;
    return { topicId: t.id, take: (signed) => send(projectsRouter, "POST", "/api/projects", { name: slug, slug, path: inner }, signed) };
  },
  "POST /api/projects/:id/restore": (from, to) => {
    const outer = folder();
    const inner = folder(outer);
    project(outer, from);
    const id = project(inner, to);
    ctx.projectStore.archive(id);
    const t = chat({ projectPath: inner });
    return { topicId: t.id, take: (signed) => send(projectsRouter, "POST", `/api/projects/${id}/restore`, {}, signed) };
  },
};

const ok = (status: number) => status === 200 || status === 201;

describe.each(Object.keys(roads))("%s", (name) => {
  const setup = roads[name]!;

  test.each([["ask", "review"], ["review", "auto-apply"], ["review", "yolo"]] as const)("widening %s to %s: 403 unsigned with nothing changed, passes signed", async (from, to) => {
    const road = setup(from, to);
    expect(effective(road.topicId)).toBe(from);
    const before = stored(road.topicId);
    const refused = await road.take(false);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("person_only");
    expect(stored(road.topicId)).toEqual(before);
    expect(effective(road.topicId)).toBe(from);

    expect(ok((await road.take(true)).status)).toBe(true);
    expect(effective(road.topicId)).toBe(to);
  });

  test("tightening passes unsigned", async () => {
    const road = setup("yolo", "ask");
    expect(effective(road.topicId)).toBe("yolo");
    expect(ok((await road.take(false)).status)).toBe(true);
    expect(effective(road.topicId)).toBe("ask");
  });
});

describe("the stored level follows the policy in force", () => {
  test("a yolo level sent with a null policy under a review default does not stick", async () => {
    const t = chat();
    const res = await send(topicsRouter, "PATCH", `/api/topics/${t.id}`, { autonomyLevel: "yolo", permissionPolicy: null }, false);
    expect(res.status).toBe(200);
    expect(stored(t.id)).toMatchObject({ autonomy_level: "auto-apply", permission_policy: null });
    expect(effective(t.id)).toBe("review");
  });

  test("tightening by project lowers a leftover yolo level too", async () => {
    const strict = folder();
    project(strict, "ask");
    const t = chat({ autonomyLevel: "yolo" });
    expect((await send(topicsRouter, "PATCH", `/api/topics/${t.id}`, { projectPath: strict }, false)).status).toBe(200);
    expect(stored(t.id).autonomy_level).toBe("ask");
  });
});

describe("an agent's roads", () => {
  const session = (t: Topic) => `/api/sessions/${encodeURIComponent(t.sessionKey)}`;

  test("an agent that moves its own chat into a looser project is refused, into a stricter one passes", async () => {
    const [here, loose, strict] = [folder(), folder(), folder()];
    project(here, "review"); project(loose, "yolo"); project(strict, "ask");
    const t = chat({ projectPath: here });
    const state = join(topicsHome(), "daemon-state.json");
    mkdirSync(topicsHome(), { recursive: true });
    writeFileSync(state, JSON.stringify({ pid: 1, port: 1, token: AGENT_TOKEN, startedAt: "x" }));
    try {
      const move = (projectPath: string) => send(topicsRouter, "POST", `${session(t)}/move-chat`, { topicId: t.id, projectPath }, false, { "x-daemon-token": AGENT_TOKEN });
      const refused = await move(loose);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe("person_only");
      expect(stored(t.id).project_path).toBe(here);
      expect((await move(strict)).status).toBe(200);
      expect(effective(t.id)).toBe("ask");
    } finally {
      rmSync(state, { force: true });
    }
  });

  test("open_project into a looser project binds the chat and pins the policy it had", async () => {
    const [here, loose] = [folder(), folder()];
    project(here, "ask"); project(loose, "yolo");
    const t = chat({ projectPath: here, autonomyLevel: "yolo" });
    expect((await send(topicsRouter, "POST", `${session(t)}/open-project`, { ref: loose }, false)).status).toBe(200);
    expect(stored(t.id)).toEqual({ project_path: loose, permission_policy: "ask", autonomy_level: "ask" });
    expect(effective(t.id)).toBe("ask");
  });

  test("open_project into a looser project with no chat of its own: listed there, and still on the policy it had", async () => {
    const [here, loose] = [folder(), folder()];
    project(here, "ask"); project(loose, "yolo");
    const t = chat({ projectPath: here });
    expect(ctx.getTopicById(t.id)!.listed ?? false).toBe(false);
    expect((await send(topicsRouter, "POST", `${session(t)}/open-project`, { ref: loose }, false)).status).toBe(200);
    expect(ctx.getTopicById(t.id)!.listed).toBe(true);
    expect(stored(t.id)).toEqual({ project_path: loose, permission_policy: "ask", autonomy_level: "ask" });
  });

  test("open_project into a stricter project pins nothing: the chat follows it", async () => {
    const [here, strict] = [folder(), folder()];
    project(here, "yolo"); project(strict, "ask");
    const t = chat({ projectPath: here });
    expect((await send(topicsRouter, "POST", `${session(t)}/open-project`, { ref: strict }, false)).status).toBe(200);
    expect(stored(t.id)).toMatchObject({ project_path: strict, permission_policy: null });
    expect(effective(t.id)).toBe("ask");
  });

  test("new_topic from an ask chat under a yolo default is born ask", async () => {
    setGlobalPolicy(ctx.db as never, "yolo");
    const t = chat({ permissionPolicy: "ask", autonomyLevel: "ask" });
    const res = await send(topicsRouter, "POST", `${session(t)}/new-topic`, { title: "born from ask" }, false);
    expect(res.status).toBe(200);
    expect(effective(String(res.body.topicId))).toBe("ask");
  });
});

describe("writes nobody can sign keep the policy the chat had", () => {
  test("a card moved to a looser board takes its chat along, still ask", () => {
    const [here, loose] = [folder(), folder()];
    const source = project(here, "ask");
    const target = project(loose, "yolo");
    const t = chat({ projectPath: here, archived: true });
    const tasks = createTaskService(ctx.db);
    const card = tasks.create({ projectId: source, text: "moved card" });
    ctx.db.prepare("UPDATE tasks SET assigned_topic_id = ?, status = 'done' WHERE id = ?").run(t.id, card.id);
    tasks.moveToProject({ taskId: card.id, projectId: source, toProjectId: target });
    expect(stored(t.id)).toEqual({ project_path: loose, permission_policy: "ask", autonomy_level: "ask" });
  });

  test("an automatic registration inside a strict project loosens no chat", () => {
    setGlobalPolicy(ctx.db as never, "yolo");
    const outer = folder();
    const inner = folder(outer);
    project(outer, "ask");
    const t = chat({ projectPath: inner });
    const slug = `auto-${++seq}`;
    ctx.projectStore.createKeepingPolicies({ name: slug, slug, path: inner });
    expect(effective(t.id)).toBe("ask");
    expect(stored(t.id).permission_policy).toBe("ask");
  });
});
