/**
 * The ingress of a mirrored card on a NODE: `/api/nodes/runs`.
 *
 * A real temporary git repository stands in for the node's checkout, with a
 * delivery branch one commit ahead of `main`, so the bundle that comes back
 * is verified by git itself and planted into a second clone: the round trip
 * of the KANBAN-76 scenario where the branch comes back as a bundle, not a
 * stub of it.
 *
 * @covers KANBAN-76
 * @covers MACHINE-02
 * @covers GUEST-17
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { join } from "node:path";
import { writeFileSync, appendFileSync, mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import type { AppContext, RouteHandler } from "../../server/types";
import { hashToken } from "../../server/lib/device-auth";
import { resolveDelegatedCredential } from "../../server/lib/identity";
import { createNodeClient, readDelegatedNodeToken } from "../../server/services/node-client";
import { setupTestDataDir, cleanupTestDataDir, createTestAppContext, testTmpDir } from "./helpers";
import { projectIdForPath } from "../../shared/board";
import { bundleBranch, carriedRef } from "../../server/services/branch-on-origin";
import { resolveBranchBaseRef } from "../../server/services/worktree-for-agent";

const ROOT = testTmpDir("nodes-routes");
const REPO = join(ROOT, "repo");
const CLONE = join(ROOT, "clone");
const DELIVERY_BRANCH = "topics/mirror-run";
const EMPTY_BRANCH = "topics/empty-run";
const ORIGIN_SSH = "git@github.com:Acme/Widgets.git";
const ORIGIN_HTTPS = "https://github.com/acme/widgets";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "node-test",
  GIT_AUTHOR_EMAIL: "node-test@example.invalid",
  GIT_COMMITTER_NAME: "node-test",
  GIT_COMMITTER_EMAIL: "node-test@example.invalid",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: GIT_ENV, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

let ctx: AppContext;
let router: RouteHandler;
let projectId: string;
/** The board id of the same project: what a card carries (hash of the path). */
let boardId: string;
let mainSha: string;
let deliverySha: string;
let failNodeBoardDelete = false;
/** Per-run worktree stubs (KANBAN-76 part 2), keyed by run id; empty by default. */
const worktreeByTask = new Map<string, { absPath: string; branchName: string | null; mode: "branch" | "reuse" | "detached" }>();

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const url = new URL(`http://h${path}`);
  const req = new Request(url, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const resp = await router(req, url, url.pathname, method);
  if (!resp) throw new Error(`no route for ${method} ${path}`);
  return resp;
}

const DELEGATED_PERSON = "person-confined";
const DELEGATED_DEVICE = "device-confined";
const DELEGATED_CAPABILITY = "capability-confined";
const DELEGATED_TOKEN = "confined-node-credential-0123456789";
const DELEGATED_HEADERS = {
  cookie: `topics_device=${DELEGATED_TOKEN}`,
  "x-topics-delegated-capability": DELEGATED_CAPABILITY,
};
let delegatedMachineId: string;

function delegatedBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    originTaskId: "origin-task-confined",
    originUrl: ORIGIN_HTTPS,
    text: "confined delegated run",
    description: "immutable execution envelope",
    ...overrides,
  };
}

async function mirror(originTaskId: string, originUrl = ORIGIN_HTTPS): Promise<{ status: number; body: any }> {
  const resp = await call("POST", "/api/nodes/runs", { originTaskId, originUrl, text: `mirror of ${originTaskId}` });
  return { status: resp.status, body: await resp.json() };
}

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));

  // The node's checkout: one commit on main, a delivery branch one commit
  // ahead, an empty branch sitting on main, and an ssh-style origin so the
  // POST can present the https spelling of the same repository.
  git(ROOT, "init", "-q", "-b", "main", REPO);
  writeFileSync(join(REPO, "README.md"), "widgets\n");
  git(REPO, "add", "README.md");
  git(REPO, "commit", "-q", "-m", "first");
  mainSha = git(REPO, "rev-parse", "HEAD");
  git(REPO, "remote", "add", "origin", ORIGIN_SSH);
  git(REPO, "checkout", "-q", "-b", DELIVERY_BRANCH);
  appendFileSync(join(REPO, "README.md"), "delivered by the node\n");
  git(REPO, "commit", "-q", "-am", "node delivery");
  deliverySha = git(REPO, "rev-parse", "HEAD");
  git(REPO, "checkout", "-q", "main");
  git(REPO, "branch", EMPTY_BRANCH, "main");

  // The origin board's checkout: it has main, and nothing else.
  git(ROOT, "clone", "-q", REPO, CLONE);

  ctx = await createTestAppContext();
  ctx.requestIp = () => "127.0.0.1";
  projectId = ctx.projectStore.create({ name: "widgets", slug: "widgets", path: REPO }).id;
  boardId = projectIdForPath(REPO);
  delegatedMachineId = ctx.machineStore.upsertLocal().id;
  const now = Date.now();
  ctx.db.run(
    `INSERT INTO people (id, display_name, created_at, origin, rev, updated_at)
     VALUES (?, 'Confined collaborator', ?, 'local', 0, ?)`,
    [DELEGATED_PERSON, now, now],
  );
  const owner = ctx.db.query("SELECT person_id FROM installation_owners WHERE is_default = 1").get() as
    | { person_id: string }
    | null;
  if (!owner) throw new Error("test installation has no owner");
  ctx.db.run(
    `INSERT INTO machine_repository_authorizations
       (id, machine_id, repository_key, authorized_by_person_id, authorized_at)
     VALUES ('machine-repo-confined', ?, 'github.com/acme/widgets', ?, ?)`,
    [delegatedMachineId, owner.person_id, now],
  );
  ctx.db.run(
    `INSERT INTO delegated_node_authorizations
       (id, capability_id, credential_hash, subject_person_id, subject_device_id, machine_id,
        repository_key, model, effort, max_duration_minutes, max_attempts, fanout,
        authorized_by_person_id, authorized_at)
     VALUES ('node-auth-confined', ?, ?, ?, ?, ?,
       'github.com/acme/widgets', 'gpt-5', 'medium', 10, 1, 1, ?, ?)`,
    [DELEGATED_CAPABILITY, hashToken(DELEGATED_TOKEN), DELEGATED_PERSON, DELEGATED_DEVICE, delegatedMachineId, owner.person_id, now],
  );

  const { createNodesRouter } = await import("../../server/routes/nodes");
  const { createTasksRouter } = await import("../../server/routes/tasks");
  const tasksRouter = createTasksRouter(ctx);
  router = createNodesRouter(ctx, {
    deleteBoardTask: (pid, taskId) => {
      if (failNodeBoardDelete) return Promise.resolve(new Response("offline", { status: 503 }));
      const url = new URL(`http://h/api/boards/${pid}/tasks/${taskId}`);
      return tasksRouter(new Request(url, { method: "DELETE" }), url, url.pathname, "DELETE");
    },
    taskModels: () => ["gpt-5", "gpt-mini"],
    worktreeOfTask: (taskId) => worktreeByTask.get(taskId) ?? null,
  });
});

afterAll(async () => {
  await cleanupTestDataDir(ROOT);
});

describe("nodes routes: ingress of a mirrored card", () => {
  test("catalog bootstrap reports node models but creates no execution authority", async () => {
    const requested = await call("POST", "/api/nodes/delegated-requests", {
      purpose: "catalog",
      repositoryKey: "github.com/acme/widgets",
      originMachineId: "origin-machine-different-uuid",
    });
    expect(requested.status).toBe(201);
    const opened = await requested.json();
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_authorizations").get()).toEqual({ n: 1 });

    const approved = await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/approve`, { projectId });
    expect(approved.status).toBe(200);
    const claim = await call("GET", `/api/nodes/delegated-requests/${opened.requestId}/claim?claim=${opened.claim}`);
    expect(await claim.json()).toMatchObject({ state: "approved", models: ["gpt-5", "gpt-mini"] });
    expect(claim.headers.get("set-cookie")).toBeNull();
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_authorizations").get()).toEqual({ n: 1 });

    expect((await call("POST", "/api/nodes/delegated-runs", delegatedBody({ originTaskId: "catalog-cannot-run" }))).status)
      .toBe(403);
    expect((await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/ack?claim=${opened.claim}`)).status).toBe(200);
    const originalIp = ctx.requestIp;
    const originalIdentity = ctx.requestIdentity;
    ctx.requestIp = () => "203.0.113.20";
    ctx.requestIdentity = () => null;
    try {
      expect((await call("DELETE", `/api/nodes/delegated-requests/${opened.requestId}`)).status).toBe(403);
      expect((await call("DELETE", `/api/nodes/delegated-requests/${opened.requestId}?claim=${opened.claim}`)).status).toBe(200);
    } finally {
      ctx.requestIp = originalIp;
      ctx.requestIdentity = originalIdentity;
    }
  });

  test("an authorization for a model absent from the node catalog cannot be approved", async () => {
    const requested = await call("POST", "/api/nodes/delegated-requests", {
      purpose: "authorization",
      capabilityId: "cap-unavailable-model",
      repositoryKey: "github.com/acme/widgets",
      originPersonId: "origin-person",
      originDeviceId: "origin-device",
      originMachineId: "origin-machine",
      model: "model-not-installed-on-node",
      effort: "medium",
      maxDurationMinutes: 10,
    });
    expect(requested.status).toBe(201);
    const opened = await requested.json();
    const approved = await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/approve`, { projectId });
    expect(approved.status).toBe(409);
    expect(await approved.json()).toMatchObject({ code: "model_unavailable" });
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_authorizations WHERE capability_id='cap-unavailable-model'").get())
      .toEqual({ n: 0 });
  });

  test("handshake delegato crea grant repo e credenziale confinata soltanto dopo approvazione owner", async () => {
    const requested = await call("POST", "/api/nodes/delegated-requests", {
      purpose: "authorization",
      capabilityId: "cap-handshake",
      repositoryKey: "github.com/acme/widgets",
      originPersonId: "origin-person",
      originDeviceId: "origin-device",
      originMachineId: "origin-machine",
      model: "gpt-5",
      effort: "medium",
      maxDurationMinutes: 10,
    });
    expect(requested.status).toBe(201);
    const opened = await requested.json();
    expect(opened.claim).toBeString();
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_authorizations WHERE capability_id='cap-handshake'").get())
      .toEqual({ n: 0 });

    const pending = await (await call("GET", "/api/nodes/delegated-requests")).json();
    expect(pending.requests.find((r: any) => r.id === opened.requestId)).toMatchObject({
      capabilityId: "cap-handshake", state: "pending", repositoryKey: "github.com/acme/widgets",
    });
    expect(JSON.stringify(pending)).not.toContain(opened.claim);

    const approved = await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/approve`, { projectId });
    expect(approved.status).toBe(200);
    const authorization = ctx.db.query(`SELECT id,subject_person_id,subject_device_id,machine_id,expires_at
      FROM delegated_node_authorizations WHERE capability_id='cap-handshake'`).get() as any;
    expect(authorization).toMatchObject({ subject_person_id: "origin-person", subject_device_id: "origin-device" });
    expect(authorization.machine_id).toBe(delegatedMachineId);
    expect(authorization.expires_at).toBeGreaterThan(Date.now());

    const claim = await call("GET", `/api/nodes/delegated-requests/${opened.requestId}/claim?claim=${opened.claim}`);
    expect(claim.status).toBe(200);
    expect(claim.headers.get("set-cookie")).toContain("topics_device=");
    const claimBody = await claim.json();
    expect(claimBody).toMatchObject({ state: "approved", authorizationId: authorization.id });
    expect(JSON.stringify(claimBody)).not.toContain("token");
    {
      const firstCookie = claim.headers.get("set-cookie");
      const recovered = await call("GET", `/api/nodes/delegated-requests/${opened.requestId}/claim?claim=${opened.claim}`);
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ state: "approved", authorizationId: authorization.id });
      expect(recovered.headers.get("set-cookie")).not.toBe(firstCookie);
      expect(ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_authorizations WHERE capability_id='cap-handshake'").get())
        .toEqual({ n: 1 });
      const recoveredCookie = recovered.headers.get("set-cookie");
      expect(resolveDelegatedCredential(ctx.db, recoveredCookie, "cap-handshake")).not.toBeNull();
      ctx.db.query("UPDATE delegated_node_authorizations SET expires_at=? WHERE id=?").run(Date.now() - 1, authorization.id);
      expect(resolveDelegatedCredential(ctx.db, recoveredCookie, "cap-handshake")).toBeNull();
      ctx.db.query("UPDATE delegated_node_authorizations SET expires_at=? WHERE id=?").run(Date.now() + 60_000, authorization.id);
    }
    expect((await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/ack?claim=${opened.claim}`)).status).toBe(200);
    const claimedAgain = await call("GET", `/api/nodes/delegated-requests/${opened.requestId}/claim?claim=${opened.claim}`);
    expect(await claimedAgain.json()).toEqual({ state: "active" });
    expect(claimedAgain.headers.get("set-cookie")).toBeNull();

    const replacement = await (await call("POST", "/api/nodes/delegated-requests", {
      purpose: "authorization",
      capabilityId: "cap-handshake",
      repositoryKey: "github.com/acme/widgets",
      originPersonId: "origin-person",
      originDeviceId: "origin-device",
      originMachineId: "origin-machine",
      model: "gpt-5",
      effort: "low",
      maxDurationMinutes: 5,
    })).json();
    const originalIdentity = ctx.requestIdentity;
    ctx.requestIdentity = () => ({ role: "guest", deviceId: DELEGATED_DEVICE });
    expect((await call("POST", `/api/nodes/delegated-requests/${replacement.requestId}/approve`, { projectId })).status).toBe(403);
    ctx.requestIdentity = originalIdentity;
    expect((await call("POST", `/api/nodes/delegated-requests/${replacement.requestId}/approve`, { projectId })).status).toBe(200);
    const replaced = ctx.db.query("SELECT id,effort,max_duration_minutes FROM delegated_node_authorizations WHERE capability_id='cap-handshake'").get();
    expect(replaced).toEqual({ id: authorization.id, effort: "low", max_duration_minutes: 5 });
    expect(ctx.db.query("SELECT state FROM delegated_node_requests WHERE id=?").get(opened.requestId)).toEqual({ state: "revoked" });
  });

  test("POST crea la card specchiata in todo con la nota d'origine, e un secondo POST torna lo stesso runId", async () => {
    const first = await mirror("origin-task-1");
    expect(first.status).toBe(201);
    // On the BOARD, like any card: the node's dispatcher resolves a checkout by
    // board id only, and the store UUID parked the run (PC node, 2026-10-26).
    expect(first.body.projectId).toBe(boardId);
    expect(boardId).not.toBe(projectId);
    const runId = first.body.runId as string;

    const { createTaskService } = await import("../../server/services/tasks");
    const got = createTaskService(ctx.db).get(runId)!;
    expect(got.task.status).toBe("todo");
    expect(got.task.projectId).toBe(boardId);
    const service = got.comments.filter((c) => c.kind === "service");
    expect(service.length).toBe(1);
    expect(service[0].content).toContain("github.com/acme/widgets");
    expect(service[0].content).toContain("origin-task-1");

    const again = await mirror("origin-task-1", ORIGIN_SSH);
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(runId);
    expect(createTaskService(ctx.db).get(runId)!.comments.filter((c) => c.kind === "service").length).toBe(1);
  });

  // 13/11: a resend answered with the finished copy replayed its old delivery.
  test("POST on a live copy that is already in review archives it and starts a new run; one still working stays idempotent", async () => {
    const first = await mirror("origin-task-resend");
    expect(first.status).toBe(201);
    ctx.db.run("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?", [first.body.runId]);
    const retry = await mirror("origin-task-resend");
    expect(retry.status).toBe(200);
    expect(retry.body.runId).toBe(first.body.runId);

    ctx.db.run("UPDATE tasks SET status = 'review', dispatch_state = 'delivered' WHERE id = ?", [first.body.runId]);
    const again = await mirror("origin-task-resend");
    expect(again.status).toBe(201);
    expect(again.body.runId).not.toBe(first.body.runId);
    const old = ctx.db.query("SELECT archived FROM tasks WHERE id = ?").get(first.body.runId) as { archived: number };
    expect(old.archived).toBe(1);
  });

  // The archive does NOT move the status: without `archived` on the wire, the origin server
  // cannot tell a run still going from one whose card was archived here, and after a restart
  // it reattaches to it forever (card 4a1a6d3d, 22/11).
  test("GET di una corsa archiviata dice archived, con lo status ancora in_progress", async () => {
    const created = await mirror("origin-task-archived");
    expect(created.status).toBe(201);
    const runId = created.body.runId as string;
    ctx.db.run("UPDATE tasks SET status = 'in_progress', dispatch_state = 'working' WHERE id = ?", [runId]);

    const live = await (await call("GET", `/api/nodes/runs/${runId}`)).json() as { status: string; archived: boolean };
    expect(live).toMatchObject({ status: "in_progress", archived: false });

    ctx.db.run("UPDATE tasks SET archived = 1 WHERE id = ?", [runId]);
    const gone = await (await call("GET", `/api/nodes/runs/${runId}`)).json() as { status: string; archived: boolean };
    expect(gone).toMatchObject({ status: "in_progress", archived: true });
  });

  // df5fd8c5, 30/10: a card with a branch of its own restarted from main on the other machine.
  test("il ramo base della card d'origine arriva sulla card specchio; un nome non valido è rifiutato", async () => {
    // Origin is unreachable from this checkout (a fake ssh URL): the branch rides as a bundle.
    const branchBundle = Buffer.from((await bundleBranch(REPO, DELIVERY_BRANCH))!).toString("base64");
    const ok = await call("POST", "/api/nodes/runs", {
      originTaskId: "origin-task-base", originUrl: ORIGIN_HTTPS, text: "mirror with base", baseBranch: DELIVERY_BRANCH, branchBundle,
    });
    expect(ok.status).toBe(201);
    const { createTaskService } = await import("../../server/services/tasks");
    expect(createTaskService(ctx.db).get((await ok.json() as any).runId)!.task.baseBranch).toBe(DELIVERY_BRANCH);

    const bad = await call("POST", "/api/nodes/runs", {
      originTaskId: "origin-task-bad-base", originUrl: ORIGIN_HTTPS, text: "mirror with bad base", baseBranch: "--upload-pack=x",
    });
    expect(bad.status).toBe(400);

    const none = await mirror("origin-task-no-base");
    expect(createTaskService(ctx.db).get(none.body.runId as string)!.task.baseBranch).toBeUndefined();
  });

  test("a node that cannot reach origin: no bundle is a 409 branch_unreachable, a bundle plants the branch as the base", async () => {
    const body = { originUrl: ORIGIN_HTTPS, text: "mirror without origin", baseBranch: EMPTY_BRANCH };
    const refused = await call("POST", "/api/nodes/runs", { ...body, originTaskId: "origin-task-unreachable" });
    expect(refused.status).toBe(409);
    expect((await refused.json() as any).code).toBe("branch_unreachable");

    const tip = git(REPO, "rev-parse", DELIVERY_BRANCH);
    const bundle = await bundleBranch(REPO, DELIVERY_BRANCH);
    const planted = await call("POST", "/api/nodes/runs", {
      ...body, originTaskId: "origin-task-planted", baseBranch: DELIVERY_BRANCH, branchBundle: Buffer.from(bundle!).toString("base64"),
    });
    expect(planted.status).toBe(201);
    expect(git(REPO, "rev-parse", carriedRef(DELIVERY_BRANCH))).toBe(tip);
    const base = await resolveBranchBaseRef(REPO, DELIVERY_BRANCH);
    expect(git(REPO, "rev-parse", base.baseRef)).toBe(tip);
  });

  test("a mirror runs on THIS machine even when its board has a default machine", async () => {
    // With a board default the service gives an absent machineId the default: a
    // mirror born that way would leave again, toward the default machine.
    ctx.db.run("INSERT OR REPLACE INTO board_settings (project_id, dispatch_machine_id) VALUES (?, ?)", [boardId, delegatedMachineId]);
    try {
      const r = await mirror("origin-task-board-default");
      expect(r.status).toBe(201);
      const { createTaskService } = await import("../../server/services/tasks");
      expect(createTaskService(ctx.db).get(r.body.runId as string)!.task.machineId ?? null).toBeNull();
    } finally {
      ctx.db.run("DELETE FROM board_settings WHERE project_id = ?", [boardId]);
    }
  });

  test("un'origine che nessun progetto conosce risponde no_such_repo e non crea progetti", async () => {
    const before = ctx.projectStore.list().length;
    const r = await mirror("origin-task-unknown", "https://github.com/acme/nowhere.git");
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("no_such_repo");
    // The client classifies on `code`: without it the coordinator sees a dead node and retries forever.
    expect(r.body.code).toBe("no_such_repo");
    expect(ctx.projectStore.list().length).toBe(before);
  });

  test("GET riporta ramo, commit, baseSha e diffstat della consegna, e il cursore since e' inclusivo", async () => {
    const { body } = await mirror("origin-task-2");
    const runId = body.runId as string;
    const { createTaskService } = await import("../../server/services/tasks");
    const svc = createTaskService(ctx.db);
    svc.update({ taskId: runId, actor: "human", by: "user", patch: { status: "review" }, projectId: boardId });
    svc.recordDelivery({ taskId: runId, branch: DELIVERY_BRANCH, commit: deliverySha, stat: { filesChanged: 1, insertions: 1, deletions: 0 } });

    const resp = await call("GET", `/api/nodes/runs/${runId}`);
    expect(resp.status).toBe(200);
    const run = await resp.json();
    expect(run.status).toBe("review");
    expect(run.deliveryBranch).toBe(DELIVERY_BRANCH);
    expect(run.deliveryCommit).toBe(deliverySha);
    expect(run.baseSha).toBe(mainSha);
    expect(run.commitCount).toBe(1);
    expect(run.stat).toEqual({ filesChanged: 1, insertions: 1, deletions: 0 });
    const service = run.comments.find((c: any) => c.kind === "service");
    expect(service.id).toBeTruthy();

    const sinceIt = await (await call("GET", `/api/nodes/runs/${runId}?since=${encodeURIComponent(service.createdAt)}`)).json();
    expect(sinceIt.comments.map((c: any) => c.id)).toContain(service.id);
    const sinceLater = await (await call("GET", `/api/nodes/runs/${runId}?since=9999-01-01T00:00:00.000Z`)).json();
    expect(sinceLater.comments).toEqual([]);
  });

  test("GET .../media: 200 su un path davvero allegato, 403 su un path non dichiarato, 404 se il file è sparito", async () => {
    const { body } = await mirror("origin-task-media");
    const runId = body.runId as string;
    const { createTaskService } = await import("../../server/services/tasks");
    const svc = createTaskService(ctx.db);
    const attached = join(ROOT, "screenshot-media.png");
    writeFileSync(attached, "fake png bytes");
    const missing = join(ROOT, "screenshot-gone.png");
    svc.addComment({ taskId: runId, author: "agent", content: "screenshot", media: [attached, missing] });

    const ok = await call("GET", `/api/nodes/runs/${runId}/media?path=${encodeURIComponent(attached)}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("fake png bytes");

    const unauthorized = await call("GET", `/api/nodes/runs/${runId}/media?path=${encodeURIComponent(join(ROOT, "etc-passwd"))}`);
    expect(unauthorized.status).toBe(403);
    expect(await unauthorized.json()).toMatchObject({ code: "forbidden" });

    const gone = await call("GET", `/api/nodes/runs/${runId}/media?path=${encodeURIComponent(missing)}`);
    expect(gone.status).toBe(404);
  });

  test("GET .../delegated-runs/:id/media regge lo stesso contratto del path owner", async () => {
    const original = ctx.requestIdentity;
    ctx.requestIdentity = () => ({
      role: "guest", deviceId: null, delegatedAuthorizationId: "node-auth-confined",
      delegatedCapabilityId: DELEGATED_CAPABILITY,
    });
    try {
      const created = await call("POST", "/api/nodes/delegated-runs", delegatedBody({ originTaskId: "origin-task-media-delegated" }), DELEGATED_HEADERS);
      expect(created.status).toBe(201);
      const { runId } = await created.json() as { runId: string };
      const { createTaskService } = await import("../../server/services/tasks");
      const svc = createTaskService(ctx.db);
      const attached = join(ROOT, "screenshot-media-delegated.png");
      writeFileSync(attached, "fake delegated png bytes");
      svc.addComment({ taskId: runId, author: "agent", content: "screenshot", media: [attached] });

      const ok = await call("GET", `/api/nodes/delegated-runs/${runId}/media?path=${encodeURIComponent(attached)}`, undefined, DELEGATED_HEADERS);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("fake delegated png bytes");

      const unauthorized = await call(
        "GET", `/api/nodes/delegated-runs/${runId}/media?path=${encodeURIComponent(join(ROOT, "not-attached.png"))}`, undefined, DELEGATED_HEADERS,
      );
      expect(unauthorized.status).toBe(403);
    } finally {
      ctx.requestIdentity = original;
    }
  });

  test("il bundle passa git bundle verify e pianta il ramo in un secondo clone", async () => {
    const { body } = await mirror("origin-task-bundle");
    const { createTaskService } = await import("../../server/services/tasks");
    const svc = createTaskService(ctx.db);
    svc.update({ taskId: body.runId, actor: "human", by: "user", patch: { status: "review" }, projectId: boardId });
    svc.recordDelivery({ taskId: body.runId, branch: DELIVERY_BRANCH, commit: deliverySha, stat: { filesChanged: 1, insertions: 1, deletions: 0 } });
    const resp = await call("GET", `/api/nodes/runs/${body.runId}/bundle`);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("application/octet-stream");
    expect(resp.headers.get("x-topics-base-sha")).toBe(mainSha);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
    const bundlePath = join(ROOT, "run.bundle");
    writeFileSync(bundlePath, bytes);

    const verify = git(CLONE, "bundle", "verify", bundlePath);
    expect(verify).toContain(mainSha);
    git(CLONE, "fetch", "-q", bundlePath, `${DELIVERY_BRANCH}:refs/heads/${DELIVERY_BRANCH}`);
    expect(git(CLONE, "rev-parse", `refs/heads/${DELIVERY_BRANCH}`)).toBe(deliverySha);
  });

  test("una card senza commit risponde empty con il baseSha", async () => {
    const { body } = await mirror("origin-task-3");
    const { createTaskService } = await import("../../server/services/tasks");
    createTaskService(ctx.db).recordDelivery({ taskId: body.runId, branch: EMPTY_BRANCH, commit: null });
    const resp = await call("GET", `/api/nodes/runs/${body.runId}/bundle`);
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ empty: true, baseSha: mainSha });

    const never = await mirror("origin-task-4");
    const noBranch = await call("GET", `/api/nodes/runs/${never.body.runId}/bundle`);
    expect(await noBranch.json()).toEqual({ empty: true, baseSha: mainSha });
  });

  test("a run in progress reports when its worktree last showed life, a run not started reports nothing", async () => {
    const wtPath = join(ROOT, "node-worktree-alive");
    git(REPO, "worktree", "add", "-q", "-b", "topics/alive", wtPath, "main");
    const { body } = await mirror("origin-task-alive");
    worktreeByTask.set(body.runId, { absPath: wtPath, branchName: "topics/alive", mode: "branch" });
    try {
      const before = await (await call("GET", `/api/nodes/runs/${body.runId}`)).json();
      expect(before.aliveAt).toBeNull();
      ctx.db.query("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(body.runId);
      const during = await (await call("GET", `/api/nodes/runs/${body.runId}`)).json();
      expect(typeof during.aliveAt).toBe("number");
      expect(during.aliveAt).toBeGreaterThan(Date.now() - 10 * 60_000);
    } finally {
      worktreeByTask.delete(body.runId);
      git(REPO, "worktree", "remove", "-f", wtPath);
    }
  });

  test("worktree passato a un ramo nuovo: il ramo registrato, fermo, non si consegna come se fosse nuovo", async () => {
    const wtPath = join(ROOT, "node-worktree-switched");
    const registered = "topics/registered-branch";
    const actual = "topics/registered-branch-actual";
    git(REPO, "worktree", "add", "-q", "-b", registered, wtPath, "main");
    git(wtPath, "checkout", "-q", "-b", actual);
    appendFileSync(join(wtPath, "README.md"), "committed on a branch the task never registered\n");
    git(wtPath, "commit", "-q", "-am", "actual node work");

    const { body } = await mirror("origin-task-head-mismatch");
    worktreeByTask.set(body.runId, { absPath: wtPath, branchName: registered, mode: "branch" });
    try {
      const { createTaskService } = await import("../../server/services/tasks");
      createTaskService(ctx.db).recordDelivery({ taskId: body.runId, branch: registered, commit: null });

      const run = await (await call("GET", `/api/nodes/runs/${body.runId}`)).json();
      expect(run.deliveryBranch).toBeNull();
      expect(run.deliveryCommit).toBeNull();
      expect(run.reason).toContain(actual);
      expect(run.reason).toContain(registered);

      const bundle = await call("GET", `/api/nodes/runs/${body.runId}/bundle`);
      expect(await bundle.json()).toEqual({ empty: true, baseSha: mainSha });
    } finally {
      worktreeByTask.delete(body.runId);
      git(REPO, "worktree", "remove", "-f", wtPath);
    }
  });

  test("DELETE cuts the run and sweeps what it left running in its worktree", async () => {
    const { body } = await mirror("origin-task-sweep");
    const runId = body.runId as string;
    const wt = mkdtempSync(join(tmpdir(), "node-run-wt-"));
    worktreeByTask.set(runId, { absPath: wt, branchName: null, mode: "detached" });
    // A detached child re-parented to init, like a build relaunched by the run.
    const pidFile = join(wt, "pid");
    spawn("sh", ["-c", `sleep 600 & echo $! > ${pidFile}`], { cwd: wt, stdio: "ignore" }).unref();
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 50));
    const pid = +readFileSync(pidFile, "utf8").trim();
    const isAlive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      expect(isAlive()).toBe(true);
      expect((await call("DELETE", `/api/nodes/runs/${runId}`)).status).toBe(200);
      for (let i = 0; i < 50 && isAlive(); i++) await new Promise((r) => setTimeout(r, 100));
      expect(isAlive()).toBe(false);
    } finally {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      worktreeByTask.delete(runId);
      rmSync(wt, { recursive: true, force: true });
    }
  });

  test("DELETE archivia, e' idempotente, e libera la chiave per una corsa nuova", async () => {
    const { body } = await mirror("origin-task-5");
    const runId = body.runId as string;
    expect((await call("DELETE", `/api/nodes/runs/${runId}`)).status).toBe(200);
    const row = ctx.db.query("SELECT archived FROM tasks WHERE id = ?").get(runId) as { archived: number };
    expect(row.archived).toBe(1);
    expect((await call("DELETE", `/api/nodes/runs/${runId}`)).status).toBe(200);
    expect((await call("DELETE", "/api/nodes/runs/not-a-run")).status).toBe(404);

    const rerun = await mirror("origin-task-5");
    expect(rerun.status).toBe(201);
    expect(rerun.body.runId).not.toBe(runId);
  });

  test("un dispositivo ospite riceve 403 su ogni rotta", async () => {
    const original = ctx.requestIdentity;
    ctx.requestIdentity = () => ({ role: "guest", deviceId: "guest-device" });
    try {
      expect((await call("GET", "/api/nodes/runs/whatever")).status).toBe(403);
      expect((await mirror("origin-task-guest")).status).toBe(403);
      expect((await call("DELETE", "/api/nodes/runs/whatever")).status).toBe(403);
    } finally {
      ctx.requestIdentity = original;
    }
  });

  test("il percorso confinato lega identita, repository e run id senza dare poteri owner", async () => {
    const original = ctx.requestIdentity;
    ctx.requestIdentity = () => ({
      role: "guest", deviceId: null, delegatedAuthorizationId: "node-auth-confined",
      delegatedCapabilityId: DELEGATED_CAPABILITY,
    });
    try {
      const created = await call("POST", "/api/nodes/delegated-runs", delegatedBody(), DELEGATED_HEADERS);
      expect(created.status).toBe(201);
      const { runId } = await created.json() as { runId: string };

      expect((await call("GET", `/api/nodes/delegated-runs/${runId}`, undefined, DELEGATED_HEADERS)).status).toBe(200);
      ctx.db.run("UPDATE tasks SET status = 'in_progress', archived = 1 WHERE id = ?", [runId]);
      const archived = await (await call("GET", `/api/nodes/delegated-runs/${runId}`, undefined, DELEGATED_HEADERS)).json() as { status: string; archived: boolean };
      expect(archived).toMatchObject({ status: "in_progress", archived: true });
      expect((await call("GET", "/api/nodes/delegated-runs/not-this-run", undefined, DELEGATED_HEADERS)).status).toBe(404);
      expect((await call("DELETE", "/api/nodes/delegated-runs/not-this-run", undefined, DELEGATED_HEADERS)).status).toBe(404);
      expect((await call("GET", "/api/nodes/delegated-runs/not-this-run/bundle", undefined, DELEGATED_HEADERS)).status).toBe(404);
    } finally {
      ctx.requestIdentity = original;
    }
  });

  test("mismatch di repository o identita viene negato prima di creare una card", async () => {
    const original = ctx.requestIdentity;
    const beforeTasks = (ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
    const beforeBindings = (ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_runs").get() as { n: number }).n;
    ctx.requestIdentity = () => ({ role: "guest", deviceId: null, delegatedAuthorizationId: "node-auth-confined" });
    try {
      const wrongRepo = delegatedBody({
        originTaskId: "origin-wrong-repo",
        originUrl: "https://github.com/acme/other.git",
      });
      expect((await call("POST", "/api/nodes/delegated-runs", wrongRepo, DELEGATED_HEADERS)).status).toBe(403);

      const injectedPolicy = delegatedBody({
        originTaskId: "origin-wrong-device",
        model: "gpt-5",
      });
      expect((await call("POST", "/api/nodes/delegated-runs", injectedPolicy, DELEGATED_HEADERS)).status).toBe(400);
      expect((await call("POST", "/api/nodes/delegated-runs", delegatedBody({ originTaskId: "origin-wrong-capability" }), {
        ...DELEGATED_HEADERS, "x-topics-delegated-capability": "another-capability",
      })).status).toBe(403);
    } finally {
      ctx.requestIdentity = original;
    }
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(beforeTasks);
    expect((ctx.db.query("SELECT COUNT(*) AS n FROM delegated_node_runs").get() as { n: number }).n).toBe(beforeBindings);
  });

  test("il token owner resta valido solo sul percorso owner e non apre quello confinato", async () => {
    const original = ctx.requestIdentity;
    ctx.requestIdentity = () => ({ role: "owner", deviceId: "owner-device" });
    try {
      expect((await call("POST", "/api/nodes/delegated-runs", delegatedBody())).status).toBe(403);
      expect((await mirror("origin-owner-still-valid")).status).toBe(201);
    } finally {
      ctx.requestIdentity = original;
    }
  });

  test("revocation persists on the node run and a later read cannot revive it", async () => {
    const original = ctx.requestIdentity;
    ctx.requestIdentity = () => ({ role: "guest", deviceId: null, delegatedAuthorizationId: "node-auth-confined" });
    try {
      const created = await call("POST", "/api/nodes/delegated-runs", delegatedBody({ originTaskId: "origin-revoked" }), DELEGATED_HEADERS);
      expect(created.status).toBe(201);
      const { runId } = await created.json() as { runId: string };
      ctx.db.query("UPDATE delegated_node_authorizations SET revoked_at = ? WHERE id = 'node-auth-confined'").run(Date.now());

      expect((await call("GET", `/api/nodes/delegated-runs/${runId}`, undefined, DELEGATED_HEADERS)).status).toBe(404);
      const row = ctx.db.query("SELECT revoked_at FROM delegated_node_runs WHERE run_id = ?").get(runId) as
        { revoked_at: number | null };
      expect(row.revoked_at).not.toBeNull();
      expect((await call("GET", `/api/nodes/delegated-runs/${runId}`, undefined, DELEGATED_HEADERS)).status).toBe(404);
    } finally {
      ctx.requestIdentity = original;
    }
  });

  test("node owner revocation keeps an exact cancellation retry and caps the run deadline at authorization expiry", async () => {
    const original = ctx.requestIdentity;
    try {
    const capabilityId = `node-owner-revoke-${Date.now()}`;
    const openedResponse = await call("POST", "/api/nodes/delegated-requests", {
      purpose: "authorization",
      capabilityId,
      repositoryKey: "github.com/acme/widgets",
      originPersonId: DELEGATED_PERSON,
      originDeviceId: `device-${capabilityId}`,
      originMachineId: `machine-${capabilityId}`,
      model: "gpt-5",
      effort: "medium",
      maxDurationMinutes: 10,
    });
    const opened = await openedResponse.json() as { requestId: string };
    expect((await call("POST", `/api/nodes/delegated-requests/${opened.requestId}/approve`, { projectId })).status).toBe(200);
    const binding = ctx.db.query("SELECT authorization_id FROM delegated_node_requests WHERE id=?")
      .get(opened.requestId) as { authorization_id: string };
    const expiresAt = Date.now() + 5_000;
    ctx.db.query("UPDATE delegated_node_authorizations SET expires_at=? WHERE id=?")
      .run(expiresAt, binding.authorization_id);

    ctx.requestIdentity = () => ({
      role: "guest", deviceId: null, delegatedAuthorizationId: binding.authorization_id,
      delegatedCapabilityId: capabilityId,
    });
    const headers = {
      cookie: "topics_device=node-owner-revoke-test",
      "x-topics-delegated-capability": capabilityId,
    };
    const created = await call("POST", "/api/nodes/delegated-runs", delegatedBody({
      originTaskId: `origin-${capabilityId}`,
    }), headers);
    expect(created.status).toBe(201);
    const { runId } = await created.json() as { runId: string };
    const run = ctx.db.query("SELECT deadline_at FROM delegated_node_runs WHERE run_id=?")
      .get(runId) as { deadline_at: number };
    expect(run.deadline_at).toBeLessThanOrEqual(expiresAt);

    ctx.requestIdentity = original;
    failNodeBoardDelete = true;
    const unconfirmed = await call("DELETE", `/api/nodes/delegated-requests/${opened.requestId}`);
    expect(unconfirmed.status).toBe(503);
    expect(await unconfirmed.json()).toMatchObject({ code: "delegated_cancel_unconfirmed", retryPending: true });
    expect(ctx.db.query("SELECT state,revoke_pending,last_error FROM delegated_node_requests WHERE id=?").get(opened.requestId))
      .toEqual({ state: "approved", revoke_pending: 1, last_error: "delegated_cancel_unconfirmed" });
    expect(ctx.db.query("SELECT archived FROM tasks WHERE id=?").get(runId)).toEqual({ archived: 0 });

    failNodeBoardDelete = false;
    const confirmed = await call("DELETE", `/api/nodes/delegated-requests/${opened.requestId}`);
    expect(confirmed.status).toBe(200);
    expect(ctx.db.query("SELECT state,revoke_pending,last_error FROM delegated_node_requests WHERE id=?").get(opened.requestId))
      .toEqual({ state: "revoked", revoke_pending: 0, last_error: null });
    expect(ctx.db.query("SELECT archived FROM tasks WHERE id=?").get(runId)).toEqual({ archived: 1 });
    expect(ctx.db.query("SELECT cancel_confirmed_at,cancel_error FROM delegated_node_runs WHERE run_id=?").get(runId))
      .toMatchObject({ cancel_confirmed_at: expect.any(Number), cancel_error: null });
    } finally {
      failNodeBoardDelete = false;
      ctx.requestIdentity = original;
    }
  });

  test("due installazioni sintetiche completano catalogo, approvazione, run e retry di revoca via endpoint", async () => {
    const originalIdentity = ctx.requestIdentity;
    let offlineDelete = false;
    const fetchNode = async (input: string, init: RequestInit = {}): Promise<Response> => {
      if (offlineDelete && init.method === "DELETE") throw new TypeError("node offline");
      const request = new Request(input, init);
      const url = new URL(input);
      const delegated = resolveDelegatedCredential(
        ctx.db,
        request.headers.get("cookie"),
        request.headers.get("x-topics-delegated-capability"),
      );
      ctx.requestIdentity = () => delegated ? {
        role: "guest", deviceId: null,
        delegatedAuthorizationId: delegated.authorizationId,
        delegatedCapabilityId: delegated.capabilityId,
      } : null;
      const response = await router(request, url, url.pathname, String(init.method ?? "GET"));
      if (!response) throw new Error(`node route missing: ${init.method} ${url.pathname}`);
      return response;
    };
    const remoteClient = createNodeClient({
      fetch: fetchNode, now: () => Date.now(), wait: async () => {}, version: "test", hostname: "origin-host",
    });
    const originNode = ctx.machineStore.upsertNode({
      hostname: "synthetic-node.invalid", name: "Synthetic node", baseUrl: "http://synthetic-node.invalid",
    });
    const originMachine = {
      ...ctx.machineStore.upsertLocal(), id: "origin-machine-distinct", hostname: "origin-host",
    };
    ctx.db.query(`INSERT OR IGNORE INTO machines
      (id,name,hostname,arch,platform,daemon_version,status,last_heartbeat_at,last_seen_at,created_at,updated_at)
      VALUES (?,?,?,'','','test','online',?,?,?,?)`).run(
      originMachine.id, "Origin", originMachine.hostname,
      originMachine.lastHeartbeatAt, originMachine.lastSeenAt, originMachine.createdAt, originMachine.updatedAt,
    );
    const originCtx = {
      ...ctx,
      nodeClient: remoteClient,
      requestIdentity: () => null,
      machineStore: { ...ctx.machineStore, upsertLocal: () => originMachine },
    } as AppContext;
    const { createMachinesRouter } = await import("../../server/routes/machines");
    const { createAuthRouter } = await import("../../server/routes/auth");
    const machines = createMachinesRouter(originCtx);
    const auth = createAuthRouter(originCtx, {
      repositoryKeyOf: async () => "github.com/acme/widgets",
      taskModels: () => ["gpt-5"],
    });
    const invoke = async (route: RouteHandler, method: string, path: string, body?: unknown) => {
      ctx.requestIdentity = originalIdentity;
      const url = new URL(`http://origin${path}`);
      const req = new Request(url, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const response = await route(req, url, url.pathname, method);
      if (!response) throw new Error(`origin route missing: ${method} ${path}`);
      return response;
    };

    try {
      const catalogOpened = await invoke(machines, "POST", "/api/machines/delegated-requests", {
        purpose: "catalog", machineId: originNode.id, projectId,
      });
      expect(catalogOpened.status).toBe(201);
      let catalogOrigin = (await catalogOpened.json()).request;
      const supersededCatalogNode = ctx.db.query(`SELECT id FROM delegated_node_requests
        WHERE direction='node' AND purpose='catalog' AND code=?`).get(catalogOrigin.code) as { id: string };
      const reissuedCatalog = await invoke(machines, "POST", `/api/machines/delegated-requests/${catalogOrigin.id}/reissue`);
      expect(reissuedCatalog.status).toBe(200);
      catalogOrigin = (await reissuedCatalog.json()).request;
      expect(ctx.db.query("SELECT state FROM delegated_node_requests WHERE id=?").get(supersededCatalogNode.id))
        .toEqual({ state: "revoked" });
      const catalogNode = ctx.db.query(`SELECT id FROM delegated_node_requests
        WHERE direction='node' AND purpose='catalog' AND code=?`).get(catalogOrigin.code) as { id: string };
      expect((await call("POST", `/api/nodes/delegated-requests/${catalogNode.id}/approve`, { projectId })).status).toBe(200);
      expect((await invoke(machines, "GET", `/api/machines/delegated-requests/${catalogOrigin.id}`)).status).toBe(200);
      const catalogRow = ctx.db.query(`SELECT models_json FROM machine_delegated_model_catalogs
        WHERE machine_id=? AND repository_key='github.com/acme/widgets'`).get(originNode.id) as { models_json: string };
      expect(JSON.parse(catalogRow.models_json)).toContain("gpt-5");

      const granted = await invoke(auth, "POST", "/api/auth/agent-start-capabilities", {
        projectId, subjectType: "person", subjectId: DELEGATED_PERSON,
        machineId: originNode.id, model: "gpt-5", effort: "medium", maxDurationMinutes: 10,
      });
      expect(granted.status).toBe(201);
      const capabilityId = (await granted.json()).capability.id as string;
      const authorizationOpened = await invoke(machines, "POST", "/api/machines/delegated-requests", {
        purpose: "authorization", machineId: originNode.id, capabilityId,
      });
      expect(authorizationOpened.status).toBe(201);
      const authorizationOrigin = (await authorizationOpened.json()).request;
      const authorizationNode = ctx.db.query(`SELECT id FROM delegated_node_requests
        WHERE direction='node' AND purpose='authorization' AND code=?`).get(authorizationOrigin.code) as { id: string };
      expect((await call("POST", `/api/nodes/delegated-requests/${authorizationNode.id}/approve`, { projectId })).status).toBe(200);
      expect(await (await invoke(machines, "GET", `/api/machines/delegated-requests/${authorizationOrigin.id}`)).json())
        .toMatchObject({ request: { state: "approved" } });
      expect(await (await invoke(machines, "GET", `/api/machines/delegated-requests/${authorizationOrigin.id}`)).json())
        .toMatchObject({ request: { state: "active" } });

      const token = readDelegatedNodeToken(ctx.STATE_DIR, originNode.id, capabilityId);
      expect(token).toBeString();
      const nodeAuthorization = ctx.db.query(`SELECT id,machine_id FROM delegated_node_authorizations
        WHERE capability_id=?`).get(capabilityId) as { id: string; machine_id: string };
      expect(nodeAuthorization.machine_id).toBe(delegatedMachineId);
      expect(nodeAuthorization.machine_id).not.toBe(originMachine.id);
      const delegation = { capabilityId, subjectPersonId: DELEGATED_PERSON, subjectDeviceId: `cap-${capabilityId}` };
      const created = await remoteClient.createRun({
        baseUrl: originNode.baseUrl!, token: token!, delegation,
        body: { originTaskId: "origin-two-installations", originUrl: ORIGIN_HTTPS, text: "remote real path", description: "", model: null, effort: null },
      });
      expect(created.runId).toBeString();

      offlineDelete = true;
      expect((await invoke(machines, "DELETE", `/api/machines/delegated-requests/${authorizationOrigin.id}`)).status).toBe(202);
      expect(ctx.db.query("SELECT revoke_pending FROM delegated_node_requests WHERE id=?").get(authorizationOrigin.id))
        .toEqual({ revoke_pending: 1 });
      offlineDelete = false;
      expect((await invoke(machines, "DELETE", `/api/machines/delegated-requests/${authorizationOrigin.id}`)).status).toBe(200);
      expect(ctx.db.query("SELECT revoked_at FROM delegated_node_authorizations WHERE id=?").get(nodeAuthorization.id))
        .toMatchObject({ revoked_at: expect.any(Number) });
    } finally {
      ctx.requestIdentity = originalIdentity;
    }
  });
});

// Project pause: a node never starts the run of a paused project, whether the
// pause is the origin's (it says so in the body) or this node's own.
describe("nodes routes: a paused project starts no run", () => {
  const countTasks = (): number => (ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  test("the origin says its project is paused: 409 project_paused and no card is created", async () => {
    const before = countTasks();
    const resp = await call("POST", "/api/nodes/runs", {
      originTaskId: "origin-paused-by-body", originUrl: ORIGIN_HTTPS, text: "paused origin", originPaused: true,
    });
    expect(resp.status).toBe(409);
    expect((await resp.json() as any).code).toBe("project_paused");
    expect(countTasks()).toBe(before);
  });

  test("the node's own project is paused: 409 project_paused, and it runs again after Continua", async () => {
    const { continueProject } = await import("../../server/services/project-pause");
    const { openPauseWithLimit } = await import("../helpers/paused-project");
    const before = countTasks();
    openPauseWithLimit(ctx.db, boardId, 10.4);
    try {
      const resp = await call("POST", "/api/nodes/runs", {
        originTaskId: "origin-paused-on-node", originUrl: ORIGIN_HTTPS, text: "paused node project",
      });
      expect(resp.status).toBe(409);
      expect((await resp.json() as any).code).toBe("project_paused");
      expect(countTasks()).toBe(before);
    } finally {
      continueProject(ctx.db, boardId, 10.4);
    }
    const resumed = await mirror("origin-paused-on-node");
    expect(resumed.status).toBe(201);
  });

  test("no pause and originPaused false: 201 as before", async () => {
    const resp = await call("POST", "/api/nodes/runs", {
      originTaskId: "origin-not-paused", originUrl: ORIGIN_HTTPS, text: "free", originPaused: false,
    });
    expect(resp.status).toBe(201);
  });
});
