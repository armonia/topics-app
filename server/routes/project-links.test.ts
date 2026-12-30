/**
 * `/api/project-links`: what has no project yet, the project its name or folder
 * says, and the person's yes or no. Nothing is ever linked by reading.
 *
 * @covers PROJECT-LINKS-01
 * @covers PROJECT-LINKS-02
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectLinksRouter } from "./project-links";
import { createJobsService } from "../schedule/jobs-service";
import { buildEngine, fakeRunner, migratedDb } from "../schedule/command-test-support";
import { createProjectStore, type ProjectStore } from "../services/project-store";
import { PROJECT_LINKS_DDL } from "../db/test-schema";
import { isGuestAllowedPath } from "../lib/grants";
import { projectIdForPath } from "../../shared/board-base";
import { clearTestKey, enrollTestKey, INTERFACE_MARK } from "../lib/person-signature-test-support";
import type { AppContext } from "../types";

let db: Database;
let dir: string;
let store: ProjectStore;
let jobs: ReturnType<typeof createJobsService>;
let router: ReturnType<typeof createProjectLinksRouter>;
let frames: string[];
let harbor: string;
let meadow: string;
const DAILY = { kind: "cron", expr: "0 9 * * *", tz: "UTC" };
const NOW = new Date("2026-01-01T08:50:00.000Z");

function bridge(path: string) {
  const channels = new Database(path);
  channels.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, channel TEXT, chat TEXT, thread TEXT, chat_type TEXT, meta TEXT)");
  const add = (channel: string, chat: string, thread: string | null, type: string, title: string) =>
    channels.run("INSERT INTO turns (channel, chat, thread, chat_type, meta) VALUES (?, ?, ?, ?, ?)", [channel, chat, thread, type, JSON.stringify({ chat_title: title })]);
  add("discord", "900", null, "group", "#harbor-growth");
  add("discord", "900", "77", "group", "Meadow: a thread, not the channel");
  add("discord:second", "901", null, "group", "#general");
  add("whatsapp", "39333", null, "dm", "Harbor: private");
  channels.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "project-links-"));
  bridge(join(dir, "channels.sqlite"));
  db = migratedDb();
  db.run("DROP TABLE IF EXISTS projects");
  db.run(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, slug TEXT UNIQUE, path TEXT, color TEXT, icon TEXT, archived INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT, updated_at TEXT, org_id TEXT, owner_person_id TEXT, incognito INTEGER NOT NULL DEFAULT 0, parent_id TEXT, merge_mode TEXT, publish_mode TEXT, permission_policy TEXT, permission_rules TEXT)`);
  db.run("CREATE TABLE IF NOT EXISTS worktrees (id TEXT, project_id TEXT)");
  db.run("CREATE TABLE IF NOT EXISTS people (id TEXT, display_name TEXT, revoked_at TEXT)");
  db.exec(PROJECT_LINKS_DDL);
  store = createProjectStore(db);
  harbor = store.create({ name: "Harbor", slug: "harbor", path: "/w/harborcms" }).id;
  meadow = store.create({ name: "Meadow", slug: "meadow", path: "/w/meadow" }).id;
  jobs = createJobsService(db, {
    engine: buildEngine(db, fakeRunner().runner, { now: NOW }).engine, now: () => NOW,
    projectPath: (id) => store.list().find((p) => p.id === id || projectIdForPath(p.path) === id)?.path ?? null,
  });
  const add = (id: string, name: string, extra: Record<string, unknown> = {}) =>
    jobs.create({ id, name, schedule: DAILY, action: { kind: "command", argv: ["true"], cwd: "/" }, enabled: false, ...extra });
  add("job-backup", "Backup alarm Harbor");
  add("job-clean", "Weekly clean", { action: { kind: "command", argv: ["sh", "-c", "/w/meadow/clean.sh"], cwd: "/" } });
  add("job-lost", "Weather of the day");
  add("job-once", "Harbor: one time", { schedule: { kind: "at", at: "2027-01-01T00:00:00.000Z" } });
  add("job-chat", "Harbor: morning chat", { action: { kind: "agent", prompt: "x", chatMode: "fresh" } });
  add("job-home", "Harbor: already placed", { projectId: projectIdForPath("/w/harborcms") });
  frames = [];
  router = createProjectLinksRouter({
    db, projectStore: store,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    broadcastProject: (type: string, project: { name: string }) => { frames.push(`${type} ${project.name}`); },
  } as unknown as AppContext, jobs, { channelsPath: () => join(dir, "channels.sqlite"), agentNames: () => [] });
});
afterEach(() => { clearTestKey(); db.close(); rmSync(dir, { recursive: true, force: true }); });

async function call(method: string, body?: unknown, headers: Record<string, string> = INTERFACE_MARK): Promise<{ status: number; data: any }> {
  const url = new URL("http://x/api/project-links");
  const res = await router(new Request(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }), url, url.pathname, method);
  return { status: res!.status, data: await res!.json() };
}
const subjects = async () => (await call("GET")).data.subjects as Array<{ kind: string; id: string; suggestion: unknown; movesRun: boolean; service: string | null }>;

describe("reading", () => {
  test("lists what has no project, with the project its name or folder says", async () => {
    const list = await subjects();
    expect(Object.fromEntries(list.map((s) => [s.id, s.suggestion]))).toEqual({
      "job-backup": { projectId: harbor, reason: "name" }, "job-clean": { projectId: meadow, reason: "folder" }, "job-lost": null,
      "job-chat": { projectId: harbor, reason: "name" }, "900": { projectId: harbor, reason: "name" }, "901": null,
    });
    expect(list.filter((s) => s.movesRun).map((s) => s.id)).toEqual(["job-chat"]);
    expect(list.filter((s) => s.kind === "channel").map((s) => s.service)).toEqual(["discord", "discord"]);
  });

  test("links nothing by itself", async () => {
    await subjects();
    expect(jobs.get("job-backup").projectId).toBeNull();
    expect(store.get(harbor)!.channelChats).toEqual([]);
  });

  test("no channel service: the jobs alone, and a guest never gets here", async () => {
    rmSync(join(dir, "channels.sqlite"));
    expect((await subjects()).every((s) => s.kind === "job")).toBe(true);
    expect(isGuestAllowedPath("/api/project-links")).toBe(false);
    // Connected a moment later: its channels are there on the next read.
    bridge(join(dir, "channels.sqlite"));
    expect((await subjects()).filter((s) => s.kind === "channel")).toHaveLength(2);
  });

  test("an archived project is neither offered nor linkable", async () => {
    db.run("UPDATE projects SET archived = 1 WHERE id = ?", [harbor]);
    expect((await call("GET")).data.projects.map((p: { name: string }) => p.name)).toEqual(["Meadow"]);
    const link = [{ kind: "job", id: "job-backup", projectId: harbor }];
    expect((await call("POST", { link })).data).toEqual({ linked: [], skipped: link });
  });
});

describe("the person's answer", () => {
  test("yes links jobs and several channels, leaves the job as it was and tells the windows", async () => {
    const before = jobs.get("job-backup");
    const { status, data } = await call("POST", { link: [
      { kind: "job", id: "job-backup", projectId: harbor }, { kind: "channel", id: "900", projectId: harbor }, { kind: "channel", id: "901", projectId: harbor },
    ] });
    expect(status).toBe(200);
    expect(data.linked).toHaveLength(3);
    const after = jobs.get("job-backup");
    expect({ ...before, projectId: after.projectId, updatedAt: after.updatedAt, contentDigest: after.contentDigest }).toEqual(after);
    expect(after.projectId).toBe(projectIdForPath("/w/harborcms"));
    // The digest covers the project: a switch-on confirmed on what was read before the link is refused.
    expect(after.contentDigest).not.toBe(before.contentDigest);
    expect(store.get(harbor)!.channelChats).toEqual(["900", "901"]);
    expect(frames).toEqual(["project:updated Harbor"]);
    expect((await subjects()).map((s) => s.id).sort()).toEqual(["job-chat", "job-clean", "job-lost"]);
  });

  test("a job placed meanwhile is skipped, never moved", async () => {
    const { data } = await call("POST", { link: [{ kind: "job", id: "job-home", projectId: meadow }] });
    expect(data.skipped).toHaveLength(1);
    expect(jobs.get("job-home").projectId).toBe(projectIdForPath("/w/harborcms"));
  });

  test("no is remembered, for that project only", async () => {
    await call("POST", { refuse: [{ kind: "job", id: "job-backup", projectId: harbor }, { kind: "channel", id: "900", projectId: harbor }] });
    const list = await subjects();
    expect(list.find((s) => s.id === "job-backup")!.suggestion).toBeNull();
    expect(list.find((s) => s.id === "900")!.suggestion).toBeNull();
    expect(list.find((s) => s.id === "job-clean")!.suggestion).not.toBeNull();
  });

  test("undo takes back a link and a no", async () => {
    const both = [{ kind: "job", id: "job-backup", projectId: harbor }, { kind: "channel", id: "900", projectId: harbor }];
    await call("POST", { link: both });
    await call("POST", { undo: both });
    expect(jobs.get("job-backup").projectId).toBeNull();
    expect(store.get(harbor)!.channelChats).toEqual([]);
    await call("POST", { refuse: both });
    await call("POST", { reconsider: both });
    expect((await subjects()).find((s) => s.id === "job-backup")!.suggestion).toEqual({ projectId: harbor, reason: "name" });
  });

  test("a refused project placed by hand and taken back stays refused", async () => {
    const both = [{ kind: "job", id: "job-backup", projectId: harbor }, { kind: "channel", id: "900", projectId: harbor }];
    await call("POST", { refuse: both });
    expect((await call("POST", { link: both })).data.linked).toHaveLength(2);
    await call("POST", { undo: both });
    const list = await subjects();
    for (const { id } of both) expect(list.find((s) => s.id === id)!.suggestion).toBeNull();
  });

  test("an agent cannot answer for the person", async () => {
    const link = [{ kind: "job", id: "job-backup", projectId: harbor }];
    for (const headers of [{}, { ...INTERFACE_MARK, authorization: "Bearer daemon" }]) expect((await call("POST", { link }, headers)).status).toBe(403);
    expect(jobs.get("job-backup").projectId).toBeNull();
    // The person is not asked for a fingerprint, even where the app holds a key.
    await enrollTestKey();
    expect((await call("POST", { link })).status).toBe(200);
  });

  test("a malformed answer is refused whole", async () => {
    expect((await call("POST", { link: [{ kind: "topic", id: "x", projectId: harbor }] })).status).toBe(400);
    expect((await call("POST", { link: "all" })).status).toBe(400);
  });
});
