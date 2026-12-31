/**
 * The Rust library (`src/bin/driver.rs`) on a database and a disk, held to what
 * a Bun server answered on the same ones (`parity.cases.json`). The state is
 * made by the Rust server running without Bun (`TOPICS_RUST_SOLO=1`). The good
 * answers of a delegated credential, which the HTTP contract cannot reach over
 * loopback, are asked from the LAN address.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   cargo build --release --manifest-path native/server-nodes/Cargo.toml
 *   bun test native/server-nodes/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { startTarget, type Target } from "../../tests/contract/target";
import { recordedCases } from "../recorded";

const DRIVER = process.env.TOPICS_NODES_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");
const SERVER = join(import.meta.dir, "../../server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");
const cases = recordedCases(import.meta.path);
/** The only programs the capabilities see, on every computer. */
const TOOLS = mkdtempSync(join(tmpdir(), "nodes-tools-"));
const ORIGIN = "https://example.invalid/parity/nodes.git";
const COMPARED = [
  "content-type", "cache-control", "content-disposition", "content-encoding", "vary", "etag", "x-content-type-options",
  "x-topics-base-sha", "x-topics-delivery-branch",
];

interface Identity { owner: boolean; deviceId?: string; delegated?: string }
const LOOPBACK: Identity = { owner: true };

let target: Target;
let db: Database;
let repo: string;
let child: ReturnType<typeof spawn>;
let ask: (message: unknown) => Promise<any>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, HOME: target.home,
      // A commit born at a fixed moment has the same hash on every run.
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_AUTHOR_NAME: "Parity", GIT_AUTHOR_EMAIL: "parity@example.com", GIT_COMMITTER_NAME: "Parity", GIT_COMMITTER_EMAIL: "parity@example.com",
    },
  }).trim();
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}, base = target.base): Promise<Response> {
  return fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

interface Asked { method?: string; identity?: Identity; headers?: Record<string, string>; base?: string }

/** What names one run: its folders, its ids in the order they appear, and the moment of asking. */
function still(text: string): string {
  const now = Date.now();
  const ids = new Map<string, string>();
  const root = dirname(target.home);
  return text.replaceAll(root, "<root>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `<id ${ids.size + 1}>`).get(id)!)
    .replace(/\b1\d{12}\b/g, (ms) => (Math.abs(now - Number(ms)) < 600_000 ? "<now>" : ms))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{3})?Z?/g, (iso) => (Math.abs(now - Date.parse(iso.replace(" ", "T").replace(/Z?$/, "Z"))) < 600_000 ? "<now>" : iso));
}

/** One answer in the form a case keeps: a bundle by its header, the packed objects follow from it. */
function shown(status: number, body: Buffer, header: (name: string) => string | null) {
  const text = body.toString("utf8");
  const bundle = text.startsWith("# v");
  return {
    status,
    body: still(bundle ? text.slice(0, text.indexOf("\n\n")) : text),
    headers: Object.fromEntries(COMPARED.flatMap((name) => {
      const value = header(name);
      return value === null ? [] : [[name, name === "etag" ? "<etag>" : still(value)]];
    })),
  };
}

/** Rust's answer, held to Bun's; returns Rust's. `null` from Rust fails: that route was left to Bun. */
async function same(path: string, options: Asked = {}): Promise<{ status: number; body: Buffer }> {
  const { method = "GET", identity = LOOPBACK, headers = {} } = options;
  const url = new URL(path, "http://x");
  const rust = await ask({ method, pathname: url.pathname, query: url.search.slice(1), headers, identity });
  expect(rust, `${method} ${path} was left to Bun`).not.toBeNull();
  const body = Buffer.from(rust.body, "base64");
  const who = identity.delegated ? "delegated" : identity.deviceId ? "device" : "owner";
  const key = `${method} ${still(path).replace(/%2F/g, "/").replaceAll(encodeURIComponent(dirname(target.home)).replace(/%2F/g, "/"), "<root>")} as ${who}`;
  expect({ key, ...shown(rust.status, body, (name) => rust.headers[name] ?? null) }).toEqual({ key, ...cases.take(key) });
  return { status: rust.status, body };
}

async function forwarded(path: string, options: Asked = {}): Promise<void> {
  const { method = "GET", identity = LOOPBACK, headers = {} } = options;
  const url = new URL(path, "http://x");
  expect(await ask({ method, pathname: url.pathname, query: url.search.slice(1), headers, identity })).toBeNull();
}

beforeAll(async () => {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-nodes/Cargo.toml`);
  for (const name of ["gh", "bun", "cargo", "litestream"]) {
    writeFileSync(join(TOOLS, name), "#!/bin/sh\n");
    chmodSync(join(TOOLS, name), 0o755);
  }
  symlinkSync(Bun.which("git")!, join(TOOLS, "git"));
  const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
  process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_SOLO=1", "TOPICS_RUST_GATE=1", SERVER]);
  try {
    target = await startTarget();
  } finally {
    if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
    else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  }
  repo = join(dirname(target.home), "parity-nodes");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "--initial-branch=main");
  writeFileSync(join(repo, "notes.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  git(repo, "remote", "add", "origin", ORIGIN);
  expect((await post("/api/projects", { name: "Parity nodes", path: repo })).ok).toBe(true);
  db = new Database(join(target.dataDir, "topics.db"));
  if (!db.query("SELECT 1 FROM projects").get()) throw new Error("not the server's database");

  const env = { PATH: TOOLS, HOME: target.home, DATA_DIR: target.dataDir, TZ: "UTC" };
  child = spawn(DRIVER, [join(target.dataDir, "topics.db"), target.dataDir], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  ask = (message) => new Promise((done) => {
    waiting.push((line) => done(JSON.parse(line)));
    child.stdin!.write(`${JSON.stringify(message)}\n`);
  });
}, 120_000);

afterAll(async () => {
  child?.stdin?.end();
  db?.close();
  await target?.stop();
  rmSync(TOOLS, { recursive: true, force: true });
}, 60_000);

/** A card as a primary mirrors it, then delivered on a branch with one commit. */
function deliver(run: string, branch: string, attachment: string): void {
  git(repo, "checkout", "-q", "-b", branch);
  writeFileSync(join(repo, `${branch}.txt`), "delivered\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "delivery");
  const commit = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  db.query(`UPDATE tasks SET status='review', dispatch_state=NULL, delivery_branch=?, delivery_commit=?, delivery_files_changed=1,
    delivery_insertions=1, delivery_deletions=0, agent_tokens=1200, agent_cost_cents=3, requires=? WHERE id=?`)
    .run(branch, commit, '["tool:git","os:linux","tool:git"]', run);
  mkdirSync(dirname(attachment), { recursive: true });
  writeFileSync(attachment, "evidence à\n");
  db.query(`INSERT INTO task_comments (id, task_id, author, content, mentions, media, created_at, kind)
    VALUES (?, ?, 'agent', 'Evidence «è»', NULL, ?, '2030-01-01T00:00:00.000Z', 'delivery')`)
    .run(crypto.randomUUID(), run, JSON.stringify([attachment]));
}

describe("the runs of a node, Rust against Bun", () => {
  let run: string;
  let attachment: string;

  beforeAll(async () => {
    const res = await post("/api/nodes/runs", { originTaskId: "parity-card", text: "Parity run", originUrl: ORIGIN });
    expect(res.status).toBe(201);
    run = ((await res.json()) as { runId: string }).runId;
    // Parked: no dispatcher touches it while the two are compared.
    db.query("UPDATE tasks SET status='backlog', dispatch_state=NULL WHERE id=?").run(run);
  });

  test("a run with nothing delivered", async () => {
    await same(`/api/nodes/runs/${run}`);
    await same(`/api/nodes/runs/${run}/bundle`);
  });

  test("a delivered run: report, cursor, bundle and attachment", async () => {
    attachment = join(target.dataDir, "uploads/parity-evidence.txt");
    deliver(run, "parity-delivery", attachment);
    const report = JSON.parse((await same(`/api/nodes/runs/${run}`)).body.toString());
    expect(report.commitCount).toBe(1);
    expect(report.requires).toEqual(["os:linux", "tool:git"]);
    await same(`/api/nodes/runs/${run}?since=2030-01-01T00:00:00.000Z`);
    await same(`/api/nodes/runs/${run}?since=`);
    const bundle = await same(`/api/nodes/runs/${run}/bundle`);
    expect(bundle.body.subarray(0, 16).toString()).toStartWith("# v");
    const media = await same(`/api/nodes/runs/${run}/media?path=${encodeURIComponent(attachment)}`);
    expect(media.body.toString()).toBe("evidence à\n");
    await same(`/api/nodes/runs/${run}/media?path=${encodeURIComponent(join(repo, "notes.txt"))}`);
    await same(`/api/nodes/runs/${run}/media`);
  }, 60_000);

  test("a run in progress on a worktree that changed branch", async () => {
    const path = join(dirname(repo), "parity-worktree");
    git(repo, "worktree", "add", "-q", "-b", "born-here", path);
    const project = db.query("SELECT id FROM projects").get() as { id: string };
    db.query(`INSERT INTO worktrees (id, project_id, name, branch_name, base_ref, mode, abs_path, status, created_at, updated_at)
      VALUES ('parity-wt', ?, 'parity-wt', 'born-here', 'main', 'branch', ?, 'ready', '2030-01-01', '2030-01-01')`).run(project.id, path);
    db.query("INSERT INTO task_attempts (id, task_id, idx, worktree_id, created_at) VALUES ('parity-attempt', ?, 1, 'parity-wt', '2030-01-01')").run(run);
    db.query("UPDATE tasks SET status='in_progress', machine_id=NULL WHERE id=?").run(run);
    const clean = JSON.parse((await same(`/api/nodes/runs/${run}`)).body.toString());
    expect(clean.aliveAt).toBeNumber();
    git(path, "checkout", "-q", "-b", "somewhere-else");
    const moved = JSON.parse((await same(`/api/nodes/runs/${run}`)).body.toString());
    expect(moved.deliveryBranch).toBeNull();
    expect(moved.reason).toContain("somewhere-else");
    await same(`/api/nodes/runs/${run}/bundle`);
    db.query("UPDATE tasks SET status='backlog' WHERE id=?").run(run);
  }, 60_000);

  test("runs that are not there, and callers that may not", async () => {
    for (const tail of ["", "/bundle", "/media?path=x"]) await same(`/api/nodes/runs/nothing${tail}`);
    await same("/api/nodes/delegated-runs/nothing");
    await same("/api/nodes/delegated-runs/nothing/bundle");
  });

  test("what stays Bun's: writes, a declared epoch", async () => {
    await forwarded(`/api/nodes/runs/${run}`, { method: "DELETE" });
    await forwarded("/api/nodes/runs", { method: "POST" });
    await forwarded("/api/nodes/delegated-requests");
    await forwarded(`/api/nodes/runs/${run}`, { headers: { "x-topics-primary-epoch": "3" } });
  });

  test("the capabilities of this computer", async () => {
    await same("/api/nodes/capabilities");
  });
});

describe("a node credential from the network", () => {
  test("only its own runs", async () => {
    expect(target.lanBase, "no LAN address on this machine").not.toBeNull();
    const agent = { "user-agent": "Topics/0.0.0 (parity-primary)" };
    const opened = (await (await post("/api/auth/pair/request", {}, agent, target.lanBase!)).json()) as { requestId: string; claim: string };
    expect((await post("/api/auth/pair/approve", { requestId: opened.requestId })).ok).toBe(true);
    const status = await fetch(`${target.lanBase}/api/auth/pair/status?requestId=${opened.requestId}&claim=${opened.claim}`, { headers: agent });
    const cookie = status.headers.getSetCookie()[0]!.split(";")[0]!;
    const device = (db.query("SELECT device_id FROM node_devices ORDER BY created_at DESC LIMIT 1").get() as { device_id: string }).device_id;
    const other = db.query("SELECT id FROM tasks WHERE claude_task_id = 'node-run:parity-card'").get() as { id: string };
    const options = { identity: { owner: true, deviceId: device }, headers: { cookie, ...agent }, base: target.lanBase! };
    // A run no credential recorded belongs to whoever may drive runs.
    await same(`/api/nodes/runs/${other.id}`, options);
    db.query("INSERT OR REPLACE INTO node_run_callers (task_id, device_id, machine_id, created_at) VALUES (?, 'somebody-else', NULL, 1)").run(other.id);
    const refused = await same(`/api/nodes/runs/${other.id}`, options);
    expect(refused.status).toBe(403);
    await same(`/api/nodes/runs/${other.id}/bundle`, options);
  }, 60_000);
});

describe("a delegated credential from the network", () => {
  test("its own run: report, bundle, attachment; nothing else", async () => {
    const base = target.lanBase!;
    const project = db.query("SELECT id FROM projects").get() as { id: string };
    const opened = (await (await post("/api/nodes/delegated-requests", {
      purpose: "authorization", repositoryKey: "example.invalid/parity/nodes", originMachineId: "parity-origin",
      capabilityId: "parity-capability", originDeviceId: "parity-device", originPersonId: null, model: "e2e-coding-model", effort: "high", maxDurationMinutes: 30,
    })).json()) as { requestId: string; claim: string };
    expect((await post(`/api/nodes/delegated-requests/${opened.requestId}/approve`, { projectId: project.id })).status).toBe(200);
    const claimed = await fetch(`${target.base}/api/nodes/delegated-requests/${opened.requestId}/claim?claim=${opened.claim}`);
    const cookie = claimed.headers.getSetCookie()[0]!.split(";")[0]!;
    const { authorizationId } = (await claimed.json()) as { authorizationId: string };
    const headers = { cookie, "x-topics-delegated-capability": "parity-capability" };
    const created = await post("/api/nodes/delegated-runs", { originTaskId: "delegated-card", text: "Delegated parity", originUrl: ORIGIN }, headers, base);
    expect(created.status).toBe(201);
    const run = ((await created.json()) as { runId: string }).runId;
    db.query("UPDATE tasks SET status='backlog', dispatch_state=NULL WHERE id=?").run(run);
    const attachment = join(target.dataDir, "uploads/delegated-evidence.txt");
    deliver(run, "delegated-delivery", attachment);
    const options = { identity: { owner: false, delegated: authorizationId }, headers, base };
    const report = await same(`/api/nodes/delegated-runs/${run}`, options);
    expect(report.status).toBe(200);
    await same(`/api/nodes/delegated-runs/${run}/bundle`, options);
    // Bun defect, kept: the gate's delegated allow list has no media route, so this one never reaches its handler.
    const media = await fetch(`${base}/api/nodes/delegated-runs/${run}/media?path=${encodeURIComponent(attachment)}`, { headers });
    expect(await media.json()).toMatchObject({ code: "delegated_scope" });
    await same(`/api/nodes/delegated-runs/nothing`, options);
    // Another capability id is another credential: the gate refuses it before any router.
    const wrong = await ask({ method: "GET", pathname: `/api/nodes/delegated-runs/${run}`, query: "", headers: {}, identity: options.identity });
    expect(wrong.status).toBe(404);

    // Past its deadline: Bun records the revocation, so the first read is Bun's.
    db.query("UPDATE delegated_node_runs SET deadline_at = 1 WHERE run_id = ?").run(run);
    await forwarded(`/api/nodes/delegated-runs/${run}`, options);
    expect((await fetch(`${base}/api/nodes/delegated-runs/${run}`, { headers })).status).toBe(404);
    await same(`/api/nodes/delegated-runs/${run}`, options);
  }, 60_000);
});

describe("the model token of a machine", () => {
  test("refusals are Bun's, and the token written is one Bun would accept", async () => {
    const node = { machine: { id: "parity-machine-node" } };
    db.query(`INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, base_url, status, last_heartbeat_at, last_seen_at, created_at, updated_at)
      VALUES (?, 'parity-node', 'parity-node.invalid', 'x64', 'linux', '0.0.0', 'http://127.0.0.1:9', 'online', ?, ?, ?, ?)`)
      .run(node.machine.id, ...Array(4).fill(new Date().toISOString()));
    const local = ((await (await fetch(`${target.base}/api/machines`)).json()) as { localMachineId: string }).localMachineId;
    const path = `/api/machines/${node.machine.id}/model-token`;
    await same(`/api/machines/${local}/model-token`, { method: "POST" });
    await same("/api/machines/nobody/model-token", { method: "POST" });
    await same("/api/machines/nobody/model-token", { method: "DELETE" });

    const minted = await ask({ method: "POST", pathname: path, query: "", headers: {}, identity: LOOPBACK });
    const body = JSON.parse(Buffer.from(minted.body, "base64").toString()) as { machineId: string; token: string };
    expect(Object.keys(body)).toEqual(["machineId", "token"]);
    expect(body.token).toMatch(/^tmt_[A-Za-z0-9_-]{43}$/);
    const file = join(target.dataDir, "nodes", `${node.machine.id}.model-token.sha256`);
    expect(readFileSync(file, "utf8")).toBe(`${createHash("sha256").update(body.token).digest("hex")}\n`);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    await same(path, { method: "DELETE" });
    expect(existsSync(file)).toBe(false);
  });
});
