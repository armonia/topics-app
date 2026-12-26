/**
 * S9, projects, worktrees, machines, nodes and checkpoints.
 *
 * Nothing here reaches another machine: a "node" is this same server or an
 * address that refuses the connection (port 9), and the only git remote is under
 * `.invalid`, which resolves nowhere.
 *
 * WHAT THE RUNNER CANNOT REACH. It only calls over loopback, and these good
 * answers need a credential presented from a non-loopback address. Each route
 * is pinned here with the refusal a loopback client gets. To record the good
 * answers the shared runner needs a `lan` flag on `Case` (ask `target.lanBase`,
 * send the cookie of a paired device), which is a common change:
 *   - `/api/nodes/delegated-runs` and `/:id`, `/:id/bundle`, `/:id/media`: a
 *     delegated credential (`access-gate.ts` ignores cookies on loopback);
 *   - `/api/nodes/primary/{incoming,have,commit}`: the device of the primary
 *     holding this node's channel;
 *   - `/api/machines/delegated-requests` and below: an owner DEVICE.
 *
 * DEFECTS OF BUN, recorded as they are today:
 *   - `machines.ts` `installationOwner` refuses the loopback owner (identity
 *     with no device) on every delegated-requests route: 403 `owner_required`.
 *     `nodes.ts` and `agent-start-capabilities.ts` accept the same caller;
 *
 * ROUTES WITHOUT AN ERROR ANSWER OF THEIR OWN: quota `pause`, `continue` and
 * `hold` accept any id, a project that does not exist included. And
 * `POST /api/nodes/delegated-requests/:id` has no handler: it gets the server's
 * own 404.
 *
 * OTHER BRANCHES NOT TAKEN: `POST /api/worktrees/gc` answers 501 only on a host
 * without a GC; the pairing outcomes `denied` and `tls_untrusted`, and a node
 * that reports its worktrees (it takes a heartbeat of 30 s), are not recorded.
 *
 * NOTE FOR THE MAP: `map.ts` credits a request to the FIRST claim that matches.
 * The method-less claims of `checkpoints.ts` (the namespace regex) and of
 * `nodes.ts` (`refuseForeignNodeRun`) come first and swallow the later ones, so
 * those later rows stay `contract: false` although the cases below answer them.
 *
 * @covers RUSTSRV-01
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const ORIGIN = "https://example.invalid/contract/s9.git";
const NOBODY = "00000000-0000-4000-8000-000000000000";
/** A port that refuses the connection: a node that is not there. */
const DEAD_NODE = "http://127.0.0.1:9";

function git(target: Target, cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: target.home, GIT_AUTHOR_NAME: "Contract", GIT_AUTHOR_EMAIL: "contract@example.com",
      GIT_COMMITTER_NAME: "Contract", GIT_COMMITTER_EMAIL: "contract@example.com",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
    },
  });
}

/** A repository with an origin, and two worktrees made by hand, outside Topics' root. */
function writeRepository(target: Target, root: string) {
  const repo = join(root, "s9");
  mkdirSync(repo, { recursive: true });
  git(target, repo, "init", "--initial-branch=main");
  writeFileSync(join(repo, "notes.txt"), "one\n");
  git(target, repo, "add", "-A");
  git(target, repo, "commit", "-m", "initial");
  git(target, repo, "remote", "add", "origin", ORIGIN);
  git(target, repo, "worktree", "add", "-b", "by-hand", join(root, "s9-by-hand"));
  git(target, repo, "worktree", "add", "-b", "by-tool", join(root, "s9-by-tool"));
}

/** A worktree's preview port is a hash of its scratch path: it stays a number, its value goes. */
function maskPorts(body: any): void {
  for (const row of [body, ...(body?.worktrees ?? [])]) if (typeof row?.port === "number") row.port = "<port>";
}

/**
 * A checkpoint ref carries the chat's eight hex digits, which can all be figures and slip past the runner's mask.
 * Its date is git's `iso-strict`, which writes UTC as `+00:00` or as `Z` depending on the git version.
 */
function maskPoints(body: any): void {
  for (const point of [body?.checkpoint, ...(body?.checkpoints ?? [])]) {
    if (typeof point?.ref === "string") point.ref = point.ref.replace(/topic-[0-9a-f]{8}/, "topic-<id>");
    if (typeof point?.createdAt === "string") point.createdAt = point.createdAt.replace(/\+00:00$/, "Z");
  }
}

/** The words after the colon are the runtime's own (Bun's fetch): another server has others. */
function maskNetworkError(body: any): void {
  if (typeof body?.error === "string") body.error = body.error.replace(/: .*/, ": <runtime message>");
}

/** Attaches a file to a card. A preparation, not a case: the board id in the path is a hash of a scratch folder. */
function attach(url: string, file: string): void {
  writeFileSync(file, "attached\n");
  const body = JSON.stringify({ content: "Evidence.", media: [file] });
  const script = `const r = await fetch(${JSON.stringify(url)}, { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(body)} }); process.exit(r.status === 201 ? 0 : 1);`;
  execFileSync(process.execPath, ["-e", script], { stdio: "ignore", timeout: 20_000 });
}

/**
 * Blocks until a worktree left `pending`: it is created after the 202, and the
 * cases that follow must not depend on how fast git was.
 */
function settled(url: string): void {
  const script = `for (let i = 0; i < 300; i++) { const w = await (await fetch(${JSON.stringify(url)})).json(); if (w.status !== "pending") process.exit(0); await Bun.sleep(100); } process.exit(1);`;
  execFileSync(process.execPath, ["-e", script], { stdio: "ignore", timeout: 40_000 });
}

export function cases(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const real = repo !== "/unused";
  const projects = real ? dirname(repo) : "/unused";
  if (real) writeRepository(target, projects);
  if (real) mkdirSync(join(target.dataDir, "uploads"), { recursive: true });
  const s9 = join(projects, "s9");
  const byHand = join(projects, "s9-by-hand");
  const byTool = join(projects, "s9-by-tool");
  /** `home` is `<root>/home`; the token of the registration door lives in `<root>/topics-home`. */
  const hook = () => ({ authorization: `Bearer ${readFileSync(join(dirname(target.home), "topics-home/claude-hooks/hook-token"), "utf8").trim()}` });

  const get = (name: string, path: string, match: Case["match"] = "value"): Case => ({ name, method: "GET", path, match });
  const send = (method: string, name: string, path: string, body?: unknown, match: Case["match"] = "value"): Case =>
    ({ name, method, path, body, match });
  /** A case whose path (and body) name what an earlier case created. */
  const on = (method: string, name: string, path: () => string, body?: unknown, match: Case["match"] = "value", extra: Omit<Partial<Case>, "path" | "body"> = {}): Case =>
    later({ name, method, path, body: typeof body === "function" ? (body as () => unknown) : () => body, match, ...extra });

  /** Read when the case runs, not when it is built: the server writes the token at boot. */
  const signed = (c: Case): Case => Object.defineProperty(c, "headers", { get: hook, enumerable: true });
  const project = () => `/api/projects/${kept.project}`;
  const worktree = () => `/api/worktrees/${kept.worktree}`;
  const fake = () => `/api/machines/${kept.node}`;
  const topic = () => `/api/topics/${kept.topic}`;
  const bare = () => `/api/topics/${kept.bareTopic}`;
  const run = () => `/api/nodes/runs/${kept.run}`;
  const request = (name: string) => `/api/nodes/delegated-requests/${kept[name]}`;

  /** A node-side request as a primary opens it. */
  const delegatedRequest = (purpose: "catalog" | "authorization") => ({
    purpose, repositoryKey: "example.invalid/contract/s9", originMachineId: "contract-origin",
    ...(purpose === "authorization"
      ? { capabilityId: "contract-capability", originDeviceId: "contract-device", originPersonId: null, model: "e2e-coding-model", effort: "high", maxDurationMinutes: 30 }
      : {}),
  });
  const open = (name: string, purpose: "catalog" | "authorization", id: string): Case => ({
    ...send("POST", name, "/api/nodes/delegated-requests", delegatedRequest(purpose), "shape"),
    keep: (b: any) => { kept[id] = b.requestId; kept[`${id}Claim`] = b.claim; },
  });
  const claimed = (id: string) => `${request(id)}/claim?claim=${kept[`${id}Claim`]}`;

  return [
    // Projects.
    { ...send("POST", "register the project", "/api/projects", { name: "Contract S9", path: s9 }, "value"), keep: keep("project", (b) => b.id) },
    on("GET", "the project", project),
    get("a project that is not there", `/api/projects/${NOBODY}`),
    on("PATCH", "rename the project", project, { name: "Contract S9 renamed", color: "#123456" }),
    on("PATCH", "a project color that is not one", project, { color: "red" }),
    on("GET", "the project after the rename", project),
    send("PATCH", "rename a project that is not there", `/api/projects/${NOBODY}`, { name: "x" }),

    send("POST", "icon versions", "/api/projects/icon-versions", { paths: [s9, join(projects, "missing")] }),
    send("POST", "icon versions without a list", "/api/projects/icon-versions", {}),

    send("POST", "set the quota limit", "/api/projects/quota-limit", { path: s9, limit: 20, unit: "pct" }),
    get("the quota limit after writing it", `/api/projects/quota-limit?path=${encodeURIComponent(s9)}`),
    send("POST", "a quota limit that is not a choice", "/api/projects/quota-limit", { path: s9, limit: 7, unit: "pct" }),
    send("POST", "a quota limit without a path", "/api/projects/quota-limit", { limit: 20 }),
    get("quota pause, not paused", "/api/projects/contract-quota/quota/pause"),
    send("POST", "hold until tomorrow", "/api/projects/contract-quota/quota/hold"),
    get("quota pause after the hold", "/api/projects/contract-quota/quota/pause"),
    send("POST", "continue after the hold", "/api/projects/contract-quota/quota/continue"),
    get("quota pause after continue", "/api/projects/contract-quota/quota/pause"),
    send("POST", "extend the quota", "/api/projects/contract-quota/quota/extend", { pct: 30 }),
    get("quota pause after extend", "/api/projects/contract-quota/quota/pause"),
    send("POST", "extend past a whole week", "/api/projects/contract-quota/quota/extend", { pct: 101 }),

    on("GET", "session defaults of the project", () => `${project()}/session-defaults`),
    on("PUT", "write session defaults", () => `${project()}/session-defaults`, { effort: "high" }),
    on("GET", "session defaults after the write", () => `${project()}/session-defaults`),
    on("PUT", "session defaults that are not valid", () => `${project()}/session-defaults`, { effort: 7 }),
    get("session defaults of no project", `/api/projects/${NOBODY}/session-defaults`),

    on("POST", "archive the project", () => `${project()}/archive`),
    on("GET", "the project archived", project),
    on("POST", "restore the project", () => `${project()}/restore`),
    on("GET", "the project restored", project),
    send("POST", "archive a project that is not there", `/api/projects/${NOBODY}/archive`),
    send("POST", "restore a project that is not there", `/api/projects/${NOBODY}/restore`),

    // Worktrees.
    send("POST", "worktree without a project", "/api/worktrees", { mode: "branch", base_ref: "main" }),
    on("POST", "create a worktree", () => "/api/worktrees", () => ({ project_id: kept.project, name: "contract-wt", mode: "branch", base_ref: "main" }), "value", { keep: keep("worktree", (b) => b.id) }),
    on("GET", "the worktree", () => { settled(target.base + worktree()); return worktree(); }, undefined, "value", { keep: maskPorts }),
    get("a worktree that is not there", `/api/worktrees/${NOBODY}`),
    on("PATCH", "rename the worktree", worktree, { name: "contract-renamed" }, "value"),
    on("GET", "the worktree after the rename", worktree, undefined, "value", { keep: maskPorts }),
    on("PATCH", "a worktree name that is not one", worktree, { name: "Not A Name" }),
    on("PATCH", "a worktree patch with nothing to change", worktree, {}),
    on("DELETE", "a project with a worktree cannot go", project),

    send("POST", "relocate a relative path", "/api/worktrees/relocate", { path: "relative", action: "adopt" }),
    send("POST", "preview a folder git does not list", "/api/worktrees/relocate", { path: join(projects, "missing"), action: "adopt", dryRun: true }),
    send("POST", "preview the adoption", "/api/worktrees/relocate", { path: byHand, action: "adopt", dryRun: true }),
    send("POST", "adopt a worktree made by hand", "/api/worktrees/relocate", { path: byHand, action: "adopt" }, "value"),
    on("GET", "worktrees after the adoption", () => `/api/worktrees?project_id=${kept.project}`, undefined, "value", { keep: maskPorts }),

    send("POST", "register without the token", "/api/worktrees/register", { path: byTool, creator: "contract-tool" }),
    signed(later({ name: "register a worktree of another tool", method: "POST", path: () => "/api/worktrees/register", body: () => ({ path: byTool, creator: "claude-code" }), match: "value", keep: keep("registered", (b) => b.id) })),
    on("GET", "the registered worktree", () => `/api/worktrees/${kept.registered}`, undefined, "value", { keep: maskPorts }),
    signed(later({ name: "unregister with the folder still there", method: "POST", path: () => "/api/worktrees/unregister", body: () => ({ path: byTool }), match: "value" })),
    send("POST", "unregister without the token", "/api/worktrees/unregister", { path: byTool }),
    signed(later({ name: "unregister a worktree whose folder is gone", method: "POST", path: () => { if (existsSync(byTool)) rmSync(byTool, { recursive: true }); return "/api/worktrees/unregister"; }, body: () => ({ path: byTool }), match: "value" })),
    on("GET", "the registered worktree after unregister", () => `/api/worktrees/${kept.registered}`),

    on("DELETE", "delete the worktree", worktree),
    on("GET", "the worktree after its delete", worktree),
    send("DELETE", "delete a worktree that is not there", `/api/worktrees/${NOBODY}`),
    send("POST", "one cleanup pass", "/api/worktrees/gc", undefined, "keys"),

    // Checkpoints: a chat bound to the repository, and one bound to nothing.
    { ...send("POST", "chat of the repository", "/api/topics", { name: "Contract S9 chat", projectPath: s9 }, "shape"), keep: keep("topic", (b) => b.id) },
    { ...send("POST", "chat without a folder", "/api/topics", { name: "Contract S9 bare chat" }, "shape"), keep: keep("bareTopic", (b) => b.id) },
    on("GET", "checkpoints, none", () => `${topic()}/checkpoints`),
    on("GET", "turn checkpoints, none", () => `${topic()}/turn-checkpoints`),
    on("POST", "turn restore with nothing to restore", () => `${topic()}/turn-checkpoints/restore`, {}, "value"),
    on("POST", "take a checkpoint", () => `${topic()}/checkpoints`, { description: "Contract point" }),
    on("GET", "checkpoints after taking one", () => `${topic()}/checkpoints`),
    send("POST", "checkpoint of a chat that is not there", `/api/topics/${NOBODY}/checkpoints`, {}),
    on("POST", "plan of the checkpoint", () => `${topic()}/checkpoints/0/plan`),
    on("POST", "plan of a checkpoint that is not there", () => `${topic()}/checkpoints/9/plan`),
    on("GET", "turn checkpoints after the manual one", () => `${topic()}/turn-checkpoints`, undefined, "value", { keep: maskPoints }),
    on("POST", "plan of the newest turn checkpoint", () => `${topic()}/turn-checkpoints/plan`, {}, "value", { keep: maskPoints }),
    on("POST", "turn plan with a body that is not an object", () => `${topic()}/turn-checkpoints/plan`, "[]"),
    send("POST", "turn plan of a chat that is not there", `/api/topics/${NOBODY}/turn-checkpoints/plan`, {}),
    on("POST", "restore the newest turn checkpoint", () => `${topic()}/turn-checkpoints/restore`, {}, "value", { keep: maskPoints }),
    on("POST", "turn restore without a folder", () => `${bare()}/turn-checkpoints/restore`, {}),
    get("turn checkpoints of a chat that is not there", `/api/topics/${NOBODY}/turn-checkpoints`),
    on("POST", "roll back to the checkpoint", () => `${topic()}/checkpoints/0/rollback`),
    on("GET", "checkpoints after the rollback", () => `${topic()}/checkpoints`),
    on("POST", "roll back to a checkpoint that is not there", () => `${topic()}/checkpoints/9/rollback`),
    { ...send("POST", "the global coordinator", "/api/orchestrator-sessions/global/ensure", {}, "keys"), keep: keep("coordinator", (b) => b.topic.id) },
    on("GET", "checkpoints refused to the global coordinator", () => `/api/topics/${kept.coordinator}/checkpoints`),

    // Nodes, seen from the node: before any pairing this machine has no primary.
    send("PUT", "primary bundle chunk without a channel", "/api/nodes/primary/incoming?name=contract&offset=0", "chunk"),
    send("POST", "primary commit without a channel", "/api/nodes/primary/commit", {}),
    send("POST", "primary pre-copy without a channel", "/api/nodes/primary/have", { files: [] }),

    get("worktrees of this node", "/api/nodes/worktrees", "keys"),
    get("worktrees of this node with their folders", "/api/nodes/worktrees?list=1", "keys"),
    send("POST", "write the worktrees of this node", "/api/nodes/worktrees", {}),
    send("POST", "preview a cleanup of this node", "/api/nodes/worktrees/gc?dryRun=1", undefined, "keys"),
    send("POST", "cleanup of this node", "/api/nodes/worktrees/gc", undefined, "keys"),
    get("cleanup of this node asked with GET", "/api/nodes/worktrees/gc"),

    send("POST", "run without its origin card", "/api/nodes/runs", { text: "Contract run", originUrl: ORIGIN }),
    send("POST", "run of a repository this node has not", "/api/nodes/runs", { originTaskId: "contract-card", text: "Contract run", originUrl: "https://example.invalid/contract/other.git" }),
    { ...send("POST", "start a run", "/api/nodes/runs", { originTaskId: "contract-card", text: "Contract run", originUrl: ORIGIN }, "shape"), keep: (b: any) => { kept.run = b.runId; kept.board = b.projectId; } },
    send("POST", "start the same run again", "/api/nodes/runs", { originTaskId: "contract-card", text: "Contract run", originUrl: ORIGIN }, "shape"),
    on("GET", "the run", run, undefined, "value"),
    get("a run that is not there", `/api/nodes/runs/${NOBODY}`),
    on("GET", "bundle of a run with nothing delivered", () => `${run()}/bundle`, undefined, "value"),
    get("bundle of a run that is not there", `/api/nodes/runs/${NOBODY}/bundle`),
    on("GET", "media of the run", () => {
      // Once: the runner reads the path more than one time.
      if (!kept.attached) { attach(`${target.base}/api/boards/${kept.board}/tasks/${kept.run}/comments`, attachment()); kept.attached = "yes"; }
      return `${run()}/media?path=${encodeURIComponent(attachment())}`;
    }),
    on("GET", "a file the run did not attach", () => `${run()}/media?path=${encodeURIComponent(join(s9, "notes.txt"))}`),
    get("media of a run that is not there", `/api/nodes/runs/${NOBODY}/media?path=x`),
    on("DELETE", "delete the run", run),
    on("GET", "the run after its delete", run, undefined, "value"),
    send("DELETE", "delete a run that is not there", `/api/nodes/runs/${NOBODY}`),

    send("POST", "delegated run from loopback", "/api/nodes/delegated-runs", { originTaskId: "contract-card", text: "x", originUrl: ORIGIN }),
    get("delegated run read from loopback", `/api/nodes/delegated-runs/${NOBODY}`),
    send("DELETE", "delegated run deleted from loopback", `/api/nodes/delegated-runs/${NOBODY}`),
    get("delegated bundle from loopback", `/api/nodes/delegated-runs/${NOBODY}/bundle`),
    get("delegated media from loopback", `/api/nodes/delegated-runs/${NOBODY}/media?path=x`),

    send("POST", "a delegated request that is not valid", "/api/nodes/delegated-requests", { purpose: "catalog" }),
    open("ask for the catalog", "catalog", "catalog"),
    on("GET", "claim before the approval", () => claimed("catalog")),
    on("GET", "claim with the wrong secret", () => `${request("catalog")}/claim?claim=wrong`),
    on("POST", "ack with the wrong secret", () => `${request("catalog")}/ack?claim=wrong`),
    on("POST", "approve without a checkout", () => `${request("catalog")}/approve`, {}),
    on("POST", "approve the catalog", () => `${request("catalog")}/approve`, () => ({ projectId: kept.project })),
    on("POST", "approve twice", () => `${request("catalog")}/approve`, () => ({ projectId: kept.project })),
    on("GET", "claim the catalog", () => claimed("catalog")),
    on("POST", "ack the catalog", () => `${request("catalog")}/ack?claim=${kept.catalogClaim}`),
    on("POST", "a delegated request has no POST of its own", () => request("catalog"), {}),
    send("POST", "approve a request that is not there", `/api/nodes/delegated-requests/${NOBODY}/approve`, { projectId: NOBODY }),

    open("ask to run", "authorization", "authorization"),
    on("POST", "approve the authorization", () => `${request("authorization")}/approve`, () => ({ projectId: kept.project })),
    // The cookie's Max-Age is the whole seconds left to the grant: a claim in the same millisecond as the
    // approval reads one more than a later one. The pause makes it always the later one.
    on("GET", "claim the authorization", () => (Bun.sleepSync(20), claimed("authorization")), undefined, "value"),
    on("DELETE", "revoke without the right to", () => `/api/nodes/delegated-requests/${NOBODY}`),
    on("DELETE", "revoke by claim", () => `${request("catalog")}?claim=${kept.catalogClaim}`),
    on("GET", "claim after the revocation", () => claimed("catalog")),
    on("DELETE", "owner revokes the authorization", () => `${request("authorization")}/owner-revoke`),
    send("DELETE", "owner revokes a request that is not there", `/api/nodes/delegated-requests/${NOBODY}/owner-revoke`),

    open("a request to refuse", "catalog", "refused"),
    on("POST", "deny the request", () => `${request("refused")}/deny`),
    on("POST", "deny twice", () => `${request("refused")}/deny`),
    on("GET", "claim after the denial", () => claimed("refused")),

    // Machines. The paired node of the reads and writes is a row nobody answers for.
    { ...send("POST", "a paired node", "/api/test/machines", { name: "contract-node", baseUrl: DEAD_NODE }, "shape"), keep: keep("node", (b) => b.machine.id) },
    { ...get("the machines", "/api/machines", "keys"), keep: keep("local", (b) => b.localMachineId) },
    on("GET", "the node", fake),
    get("a machine that is not there", `/api/machines/${NOBODY}`),
    on("PATCH", "rename the node", fake, { name: "contract-node-renamed" }),
    on("PATCH", "a rename to nothing", fake, { name: "" }),
    on("PATCH", "drain the node", fake, { slots: 0 }),
    on("PATCH", "too many slots", fake, { slots: 99 }),
    on("GET", "the node after the writes", fake),

    on("POST", "model token of the node", () => `${fake()}/model-token`, undefined, "shape"),
    on("DELETE", "revoke the model token", () => `${fake()}/model-token`),
    on("POST", "model token of this machine", () => `/api/machines/${kept.local}/model-token`),
    send("POST", "model token of no machine", `/api/machines/${NOBODY}/model-token`),
    send("DELETE", "revoke the token of no machine", `/api/machines/${NOBODY}/model-token`),

    get("worktrees of every machine", "/api/machines/worktrees", "keys"),
    send("POST", "write the worktrees of every machine", "/api/machines/worktrees", {}),
    on("PUT", "policy for a node that has not reported", () => `${fake()}/worktree-policy`, { maxPerProject: 3 }),
    on("PUT", "a policy that is not one", () => `${fake()}/worktree-policy`, { nothing: 1 }),
    on("PUT", "policy of this machine from here", () => `/api/machines/${kept.local}/worktree-policy`, { root: null }),
    send("PUT", "policy of no machine", `/api/machines/${NOBODY}/worktree-policy`, { root: null }),
    on("POST", "cleanup of a node that has not reported", () => `${fake()}/worktree-gc`),
    send("POST", "cleanup of no machine", `/api/machines/${NOBODY}/worktree-gc`),
    on("GET", "cleanup asked with GET", () => `${fake()}/worktree-gc`),

    on("DELETE", "delete the node", fake),
    on("GET", "the node after its delete", fake),
    send("DELETE", "delete a machine that is not there", `/api/machines/${NOBODY}`),

    // Delegated requests of the primary: an owner device only, see the header.
    send("POST", "ask a node from loopback", "/api/machines/delegated-requests", { purpose: "catalog", machineId: NOBODY }),
    send("POST", "reissue from loopback", `/api/machines/delegated-requests/${NOBODY}/reissue`),
    get("read a request from loopback", `/api/machines/delegated-requests/${NOBODY}`),
    send("DELETE", "revoke a request from loopback", `/api/machines/delegated-requests/${NOBODY}`),

    // Pairing: with this same server, which is a node like any other.
    send("POST", "pair with an address that is not one", "/api/machines/pair", { baseUrl: "ftp://node" }),
    { ...send("POST", "pair with a node that is not there", "/api/machines/pair", { baseUrl: DEAD_NODE }), keep: maskNetworkError },
    get("a pairing that is not there", `/api/machines/pair/${NOBODY}`),
    later({ name: "pair with a node", method: "POST", path: () => "/api/machines/pair", body: () => ({ baseUrl: target.base }), match: "shape", keep: keep("pairing", (b) => b.pairingId) }),
    on("GET", "pairing still waiting", () => `/api/machines/pair/${kept.pairing}`),
    { ...get("pairings to approve", "/api/auth/pair/pending", "keys"), keep: keep("pending", (b) => (b.requests ?? b.pending)[0].requestId ?? (b.requests ?? b.pending)[0].id) },
    on("POST", "approve the pairing", () => "/api/auth/pair/approve", () => ({ requestId: kept.pending })),
    // The node names itself after the machine: only the types are compared.
    on("GET", "pairing approved", () => `/api/machines/pair/${kept.pairing}`, undefined, "shape"),
    on("GET", "pairing already collected", () => `/api/machines/pair/${kept.pairing}`),
  ];

  function attachment(): string {
    return join(target.dataDir, "uploads/s9-evidence.txt");
  }
}
