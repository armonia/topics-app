/**
 * The Rust library of slice S9 on one database, held to what a Bun server
 * answered on the same state (`parity.cases.json`): status and JSON text, key
 * order included. The state is made by the Rust server running without Bun
 * (`TOPICS_RUST_SOLO=1`). Covers what the recorded contract does not reach: the
 * project list, `resolve-open`, quota limits, ports and filters.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   cargo build --release --manifest-path native/server-projects/Cargo.toml
 *   bun test ./native/server-projects/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startTarget, type Target } from "../../tests/contract/target";
import { writeFixtureRepo } from "../../tests/contract/cases";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { recordedCases } from "../recorded";

const SERVER = join(import.meta.dir, "../../server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");
const cases = recordedCases(import.meta.path);

let target: Target;
let driver: ReturnType<typeof spawnDriver>;
let repo: string;
let plain: string;

function spawnDriver(t: Target) {
  const topicsHome = join(t.home, "../topics-home");
  const child = Bun.spawn(
    [join(import.meta.dir, "target/release/driver"), join(t.dataDir, "topics.db"), t.home, topicsHome, t.dataDir],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: t.home, TZ: "UTC" } },
  );
  const reader = child.stdout.getReader();
  let rest = "";
  return {
    async ask(method: string, url: string, body?: string) {
      const [path, ...query] = url.split("?");
      child.stdin.write(`${JSON.stringify({ method, path, query: query.join("?"), body: body ?? "" })}\n`);
      await child.stdin.flush();
      while (!rest.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the driver stopped");
        rest += new TextDecoder().decode(value);
      }
      const end = rest.indexOf("\n");
      const line = rest.slice(0, end);
      rest = rest.slice(end + 1);
      return JSON.parse(line) as { status: number; body: unknown } | null;
    },
    stop: () => child.kill(),
  };
}

/** Asks the Rust server without Bun, which keeps the state. */
async function server(method: string, url: string, body?: unknown) {
  const res = await fetch(target.base + url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** What names one run: its folders, ids, ports, commits and the moment of asking. */
function still(text: string): string {
  const now = Date.now();
  const root = dirname(target.home);
  let out = text.replaceAll(root, "<root>").replaceAll(encodeURIComponent(root), "<root>").replaceAll(encodeURI(root), "<root>");
  const ids = [...projects.map((p, i) => [p.id, `<project ${i}>`]), ...worktrees.map((id, i) => [id, `<worktree ${i}>`]), ...chats.map((id, i) => [id, `<chat ${i}>`])];
  for (const [id, name] of ids) out = out.replaceAll(id!, name!);
  const seen = new Map<string, string>();
  return out.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => seen.get(id) ?? seen.set(id, `<id ${seen.size + 1}>`).get(id)!)
    .replace(/\b[0-9a-f]{40}\b/g, "<commit>")
    // The organisation and the person of this installation alone.
    .replace(/"(orgId|ownerPersonId)":"[0-9a-f]{32}"/g, '"$1":"<$1>"')
    .replace(/topic-[0-9a-f]{8}\b/g, "topic-<chat>")
    .replace(/"port":\d+/g, '"port":"<port>"')
    .replace(/\b1\d{12}\b/g, (ms) => (Math.abs(now - Number(ms)) < 600_000 ? "<now>" : ms))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{3})?Z?/g, (iso) => (Math.abs(now - Date.parse(iso.replace(" ", "T").replace(/Z?$/, "Z"))) < 600_000 ? "<now>" : iso));
}

/** Holds `got` to Bun's recorded answer for `key`. */
function held<T>(key: string, got: T): void {
  expect({ key, got }).toEqual({ key, got: cases.take<T>(key) });
}

/** The driver's status and JSON text are Bun's; returns the body. */
async function same(url: string) {
  const got = await driver.ask("GET", url);
  expect(got, url).not.toBeNull();
  held(still(url), [got!.status, still(JSON.stringify(got!.body))]);
  return got!.body as any;
}

const projects: Array<{ id: string; path: string }> = [];
const worktrees: string[] = [];
const chats: string[] = [];

beforeAll(async () => {
  const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
  process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_SOLO=1", "TOPICS_RUST_GATE=1", SERVER]);
  try {
    target = await startTarget();
  } finally {
    if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
    else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  }
  repo = writeFixtureRepo(target);
  plain = join(target.home, "projects/plain folder");
  mkdirSync(join(plain, "deep/er"), { recursive: true });
  writeFileSync(join(plain, "deep/package.json"), "{}");
  writeFileSync(join(plain, "deep/er/file.txt"), "x");
  writeFileSync(join(repo, "src/a b.ts"), "x");
  symlinkSync(repo, join(target.home, "projects/alias"));
  driver = spawnDriver(target);

  for (const [name, path] of [["One", repo], ["Two é", plain]] as const) {
    const made = await server("POST", "/api/projects", { name, path, color: name === "One" ? "#abcdef" : null });
    expect(made.status).toBe(201);
    projects.push({ id: made.body.id, path });
  }
  for (const name of ["first", "second", "third"]) {
    const made = await server("POST", "/api/worktrees", { project_id: projects[0]!.id, mode: "branch", baseRef: "main", name });
    expect(made.status).toBe(202);
    worktrees.push(made.body.id);
  }
  for (let i = 0; i < 200; i++) {
    const all = (await server("GET", "/api/worktrees")).body.worktrees as Array<{ status: string }>;
    if (all.every((w) => w.status !== "pending")) break;
    await Bun.sleep(100);
  }
}, 120_000);

afterAll(async () => {
  driver?.stop();
  await target?.stop();
}, 60_000);

const q = (path: string) => `?path=${encodeURIComponent(path)}`;

describe("projects", () => {
  test("list, lookup by path, one, session defaults", async () => {
    await same("/api/projects");
    await same("/api/projects?archived=false");
    await same("/api/projects?archived=nope");
    await same(`/api/projects${q(repo)}`);
    await same(`/api/projects${q("/nowhere")}`);
    await same(`/api/projects/${projects[0]!.id}`);
    await same("/api/projects/nobody");
    await same(`/api/projects/${projects[0]!.id}/session-defaults`);
    await server("PUT", `/api/projects/${projects[0]!.id}/session-defaults`, { model: "some-model", effort: "high", fast: true, subagentModel: "haiku" });
    await same(`/api/projects/${projects[0]!.id}/session-defaults`);
    await server("POST", `/api/projects/${projects[1]!.id}/archive`);
    await same("/api/projects?archived=true");
    await same("/api/projects");
    await server("POST", `/api/projects/${projects[1]!.id}/restore`);
  }, 60_000);

  test("resolve-open", async () => {
    const paths = [
      repo, `${repo}/`, `"${repo}"`, `file://${encodeURI(plain)}`, join(repo, "src/a b.ts"), join(plain, "deep/er/file.txt"),
      join(target.home, "projects/alias/README.md"), "/nowhere/at/all", "relative/path", "file://host/share",
    ];
    for (const path of paths) await same(`/api/projects/resolve-open${q(path)}`);
    await same("/api/projects/resolve-open");
    await same("/api/projects/resolve-open?path=");
  }, 60_000);

  test("quota limits", async () => {
    const folders = () => [
      repo, `${repo}/`, join(repo, "src"), join(target.home, "projects/alias"), plain, target.home,
      join(target.home, "projects/unknown"), join(target.home, "../topics-home/worktrees/one/gone"),
    ];
    for (const path of folders()) await same(`/api/projects/quota-limit${q(path)}`);
    for (const [path, limit, unit] of [[repo, 30, "pct"], [plain, null, undefined]] as const) {
      expect((await server("POST", "/api/projects/quota-limit", { path, limit, unit })).status).toBe(200);
    }
    for (const path of folders()) await same(`/api/projects/quota-limit${q(path)}`);
    await same("/api/projects/quota-limit");
  }, 60_000);
});

describe("worktrees", () => {
  test("list, filters, one, ports", async () => {
    const listed = await same("/api/worktrees");
    expect(listed.worktrees).toHaveLength(3);
    expect(new Set(listed.worktrees.map((w: { port: number }) => w.port)).size).toBe(3);
    await same(`/api/worktrees?project_id=${projects[0]!.id}&status=ready`);
    await same(`/api/worktrees?project_id=${projects[1]!.id}`);
    await same("/api/worktrees?project_id=");
    await same(`/api/worktrees?project_path=${encodeURIComponent(repo)}`);
    await same("/api/worktrees?project_path=/nowhere");
    await same("/api/worktrees?status=nope");
    for (const id of worktrees) await same(`/api/worktrees/${id}`);
    await same("/api/worktrees/nobody");
  }, 60_000);
});

describe("checkpoints", () => {
  async function chat(projectPath: string | null): Promise<string> {
    const made = await server("POST", "/api/topics", { name: "Parity", ...(projectPath ? { projectPath } : {}) });
    expect(made.status).toBeLessThan(300);
    chats.push(made.body.id);
    return made.body.id as string;
  }

  /** What differs between two checkpoints of the same tree: the clock. */
  const untimed = (checkpoint: Record<string, unknown>) => still(JSON.stringify({ ...checkpoint, timestamp: "", treeCommit: "" }));
  const tree = (commit: string) => execFileSync("git", ["rev-parse", `${commit}^{tree}`], { cwd: repo, env: gitEnv() }).toString().trim();

  test("a checkpoint taken by Rust is the one Bun would take", async () => {
    const [mine, theirs] = [await chat(repo), await chat(repo)];
    for (const [step, body] of [{}, { description: "named" }, { description: "" }].entries()) {
      writeFileSync(join(repo, "step.txt"), `${step}\n`);
      await server("POST", `/api/topics/${theirs}/checkpoints`, body);
      const got = (await driver.ask("POST", `/api/topics/${mine}/checkpoints`, JSON.stringify(body)))!;
      const taken = (status: number, made: any) => ({ status, checkpoint: untimed(made), tree: tree(made.treeCommit) });
      held(`checkpoint ${step}`, taken(got.status, (got.body as any).checkpoint));
    }
    // Each side reads what the other wrote, byte for byte.
    for (const id of [mine, theirs]) {
      await same(`/api/topics/${id}/checkpoints`);
      await same(`/api/topics/${id}/turn-checkpoints`);
    }
    // An unchanged tree adds no restore point, and the file still names one.
    const again = (await driver.ask("POST", `/api/topics/${mine}/checkpoints`, "{}"))!;
    expect((again.body as any).checkpoint.treeCommit).toBeString();
    expect((await same(`/api/topics/${mine}/turn-checkpoints`)).checkpoints).toHaveLength(3);
    // The server plans a rollback on the file the library wrote.
    expect((await server("POST", `/api/topics/${mine}/checkpoints/0/plan`)).body.filesRestorable).toBe(true);
  }, 60_000);

  test("chats without a folder, unknown chats, bodies left to the server", async () => {
    const bare = await chat(null);
    const got = (await driver.ask("POST", `/api/topics/${bare}/checkpoints`, "not json"))!;
    expect(Object.keys((got.body as any).checkpoint)).toEqual(["idx", "messageCount", "timestamp", "description"]);
    await same(`/api/topics/${bare}/checkpoints`);
    await same(`/api/topics/${bare}/turn-checkpoints`);
    await same("/api/topics/nobody/turn-checkpoints");
    await same("/api/topics/nobody/checkpoints");
    // A `null` body throws in Bun: the same 500.
    const thrown = await driver.ask("POST", `/api/topics/${bare}/checkpoints`, "null");
    held("a null body", thrown!.status);
    // A description that is not a string is stored as it is.
    const odd = await driver.ask("POST", `/api/topics/${bare}/checkpoints`, '{"description":5}');
    const stored = (status: number, body: any) => [status, body.checkpoint.description];
    held("a description that is a number", [odd!.status, (odd!.body as any).checkpoint.description]);
    expect(await driver.ask("GET", "/api/topics/..%2F..%2Fx/checkpoints")).toBeNull();
  }, 60_000);

  test("the message count follows the active branch", async () => {
    const [mine, theirs] = [await chat(null), await chat(null)];
    const db = new Database(join(target.dataDir, "topics.db"));
    db.run("PRAGMA busy_timeout = 5000");
    for (const id of [mine, theirs]) {
      const { session_key } = db.query("SELECT session_key FROM topics WHERE id = ?").get(id) as { session_key: string };
      let parent: string | null = null;
      for (const [i, content] of ["a", "b", "c"].entries()) {
        const message: string = crypto.randomUUID();
        db.query("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order, parent_id, branch_index) VALUES (?, ?, 'user', ?, ?, ?, ?, 0)")
          .run(message, session_key, content, new Date().toISOString(), i, parent);
        parent = message;
      }
    }
    db.close();
    const got = (await driver.ask("POST", `/api/topics/${mine}/checkpoints`, "{}"))!;
    const count = (got.body as any).checkpoint.messageCount;
    held("messages of a checkpoint", count);
    expect(count).toBeGreaterThan(0);
  }, 60_000);
});

test("routes that write a contested table or need live state are left to Bun", async () => {
  const id = projects[0]!.id;
  const left: Array<[string, string]> = [
    ["POST", "/api/projects"], ["PATCH", `/api/projects/${id}`], ["DELETE", `/api/projects/${id}`],
    ["POST", `/api/projects/${id}/archive`], ["POST", `/api/projects/${id}/restore`], ["PUT", `/api/projects/${id}/session-defaults`],
    ["GET", "/api/projects/icon"], ["POST", "/api/projects/icon-versions"], ["POST", "/api/projects/quota-limit"],
    ["GET", `/api/projects/${id}/quota/pause`], ["POST", `/api/projects/${id}/quota/continue`],
    ["POST", `/api/projects/${id}/quota/extend`], ["POST", `/api/projects/${id}/quota/hold`],
    ["POST", "/api/worktrees"], ["PATCH", `/api/worktrees/${worktrees[0]}`], ["DELETE", `/api/worktrees/${worktrees[0]}`],
    ["GET", "/api/worktrees/branches"], ["GET", "/api/worktrees/gc/plan"], ["GET", "/api/worktrees/placement"],
    ["POST", "/api/worktrees/register"], ["POST", "/api/worktrees/unregister"], ["POST", "/api/worktrees/relocate"], ["POST", "/api/worktrees/gc"],
    ["GET", "/api/machines/worktrees"], ["PUT", "/api/machines/x/worktree-policy"], ["POST", "/api/machines/x/worktree-gc"],
    ["POST", "/api/topics/x/checkpoints/0/plan"], ["POST", "/api/topics/x/checkpoints/0/rollback"],
    ["POST", "/api/topics/x/turn-checkpoints/plan"], ["POST", "/api/topics/x/turn-checkpoints/restore"],
  ];
  for (const [method, url] of left) expect(await driver.ask(method, url), `${method} ${url}`).toBeNull();
});
