/**
 * The Rust library of slice S9 against Bun on one database: the same request is
 * asked to the running server and to the driver, and status and JSON text (key
 * order included) must be equal. Covers what the recorded contract does not
 * reach: the project list, `resolve-open`, quota limits, ports and filters.
 *
 *   cargo build --release --manifest-path native/server-projects/Cargo.toml
 *   bun test ./native/server-projects/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "../../tests/contract/target";
import { writeFixtureRepo } from "../../tests/contract/cases";
import { gitEnv } from "../../tests/setup/bun-test-preload";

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

async function bun(method: string, url: string, body?: unknown) {
  const res = await fetch(target.base + url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

/** Same status and same JSON text. */
async function same(url: string) {
  const expected = await bun("GET", url);
  const got = await driver.ask("GET", url);
  expect(got, url).not.toBeNull();
  expect([got!.status, JSON.stringify(got!.body)], url).toEqual([expected.status, JSON.stringify(expected.body)]);
  return expected.body;
}

const projects: Array<{ id: string; path: string }> = [];
const worktrees: string[] = [];

beforeAll(async () => {
  target = await startTarget();
  repo = writeFixtureRepo(target);
  plain = join(target.home, "projects/plain folder");
  mkdirSync(join(plain, "deep/er"), { recursive: true });
  writeFileSync(join(plain, "deep/package.json"), "{}");
  writeFileSync(join(plain, "deep/er/file.txt"), "x");
  writeFileSync(join(repo, "src/a b.ts"), "x");
  symlinkSync(repo, join(target.home, "projects/alias"));
  driver = spawnDriver(target);

  for (const [name, path] of [["One", repo], ["Two é", plain]] as const) {
    const made = await bun("POST", "/api/projects", { name, path, color: name === "One" ? "#abcdef" : null });
    expect(made.status).toBe(201);
    projects.push({ id: made.body.id, path });
  }
  for (const name of ["first", "second", "third"]) {
    const made = await bun("POST", "/api/worktrees", { project_id: projects[0]!.id, mode: "branch", baseRef: "main", name });
    expect(made.status).toBe(202);
    worktrees.push(made.body.id);
  }
  for (let i = 0; i < 200; i++) {
    const all = (await bun("GET", "/api/worktrees")).body.worktrees as Array<{ status: string }>;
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
    await bun("PUT", `/api/projects/${projects[0]!.id}/session-defaults`, { model: "some-model", effort: "high", fast: true, subagentModel: "haiku" });
    await same(`/api/projects/${projects[0]!.id}/session-defaults`);
    await bun("POST", `/api/projects/${projects[1]!.id}/archive`);
    await same("/api/projects?archived=true");
    await same("/api/projects");
    await bun("POST", `/api/projects/${projects[1]!.id}/restore`);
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
      expect((await bun("POST", "/api/projects/quota-limit", { path, limit, unit })).status).toBe(200);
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
    const made = await bun("POST", "/api/topics", { name: "Parity", ...(projectPath ? { projectPath } : {}) });
    expect(made.status).toBeLessThan(300);
    return made.body.id as string;
  }

  /** What differs between two checkpoints of the same tree: the clock. */
  const still = (checkpoint: Record<string, unknown>) => JSON.stringify({ ...checkpoint, timestamp: "", treeCommit: "" });
  const tree = (commit: string) => execFileSync("git", ["rev-parse", `${commit}^{tree}`], { cwd: repo, env: gitEnv() }).toString().trim();

  test("a checkpoint taken by Rust is the one Bun would take", async () => {
    const [mine, theirs] = [await chat(repo), await chat(repo)];
    for (const [step, body] of [{}, { description: "named" }, { description: "" }].entries()) {
      writeFileSync(join(repo, "step.txt"), `${step}\n`);
      const expected = await bun("POST", `/api/topics/${theirs}/checkpoints`, body);
      const got = (await driver.ask("POST", `/api/topics/${mine}/checkpoints`, JSON.stringify(body)))!;
      expect(got.status).toBe(expected.status);
      const made = (got.body as any).checkpoint;
      expect(still(made)).toBe(still(expected.body.checkpoint));
      expect(tree(made.treeCommit)).toBe(tree(expected.body.checkpoint.treeCommit));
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
    // Bun plans and rolls back on the file Rust wrote.
    expect((await bun("POST", `/api/topics/${mine}/checkpoints/0/plan`)).body.filesRestorable).toBe(true);
  }, 60_000);

  test("chats without a folder, unknown chats, bodies Bun answers itself", async () => {
    const bare = await chat(null);
    const got = (await driver.ask("POST", `/api/topics/${bare}/checkpoints`, "not json"))!;
    expect(Object.keys((got.body as any).checkpoint)).toEqual(["idx", "messageCount", "timestamp", "description"]);
    await same(`/api/topics/${bare}/checkpoints`);
    await same(`/api/topics/${bare}/turn-checkpoints`);
    await same("/api/topics/nobody/turn-checkpoints");
    await same("/api/topics/nobody/checkpoints");
    expect(await driver.ask("POST", `/api/topics/${bare}/checkpoints`, "null")).toBeNull();
    expect(await driver.ask("POST", `/api/topics/${bare}/checkpoints`, '{"description":5}')).toBeNull();
    expect(await driver.ask("GET", "/api/topics/..%2F..%2Fx/checkpoints")).toBeNull();
  }, 60_000);

  test("the message count follows the active branch", async () => {
    const [mine, theirs] = [await chat(null), await chat(null)];
    for (const id of [mine, theirs]) {
      const topic = (await bun("GET", "/api/topics")).body.topics[id];
      for (const content of ["a", "b", "c"]) {
        const seeded = await bun("POST", "/api/test/seed-message", { sessionKey: topic.sessionKey, role: "user", content });
        expect(seeded.status).toBeLessThan(300);
      }
    }
    const expected = await bun("POST", `/api/topics/${theirs}/checkpoints`, {});
    const got = (await driver.ask("POST", `/api/topics/${mine}/checkpoints`, "{}"))!;
    expect((got.body as any).checkpoint.messageCount).toBe(expected.body.checkpoint.messageCount);
    expect(expected.body.checkpoint.messageCount).toBeGreaterThan(0);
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
