/**
 * `run_command` is a shell like `Bash`: the same fixed refusals at the start of
 * the process, for every engine, and one look of the reviewer on the permission
 * request. Real database, real repositories, the two real routers and real
 * processes; only the model call is a stub.
 * @covers PERMPOL-03
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addToolGrant } from "../../server/lib/tool-grants";
import { cancelPermission } from "../../server/lib/permission-bridge";
import { createPermissionRouter } from "../../server/routes/permission";
import { createProcessesRouter } from "../../server/routes/processes";
import { flushState } from "../../server/routes/processes-persist";
import { runningScripts } from "../../server/routes/processes-state";
import { insertCard, insertProject, insertTopic, openPolicyTestDb, type TestDb } from "../helpers/permission-policy-db";
import { gitEnv } from "../setup/bun-test-preload";

const TOOL = "mcp__topics__run_command";
const push = (rest: string) => ["git", "push", rest].join(" ");
/** The chats, by session key: what policy each one follows. */
const CHATS = { "rc-chat": "review", "rc-card": "review", "rc-acts": "auto-apply", "rc-ask": "ask", "rc-ask-card": "ask", "rc-free": "yolo" } as const;

let t: TestDb;
let root = "";
let live = "";
let modelCalls = 0;
let modelSays = "ALLOW";
let lastPrompt = "";
let seq = 0;

const git = (path: string, ...args: string[]) =>
  spawnSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: gitEnv() }).stdout.toString().trim();
const branchOf = (path: string) => git(path, "branch", "--show-current");

beforeAll(() => {
  t = openPolicyTestDb();
  root = realpathSync(mkdtempSync(join(tmpdir(), "run-command-refusals-")));
  live = join(root, "live");
  mkdirSync(live);
  mkdirSync(join(root, "sub"));
  git(live, "init", "-q", "-b", "main");
  git(live, "commit", "-q", "--allow-empty", "-m", "first");
  git(live, "branch", "other");
  // A remote with a known default branch: without one, a leased push is refused whatever the reviewer says.
  git(root, "init", "-q", "--bare", "-b", "main", join(root, "origin.git"));
  git(live, "remote", "add", "origin", join(root, "origin.git"));
  git(live, "push", "-q", "origin", "main");
  git(live, "remote", "set-head", "origin", "main");
  git(live, "worktree", "add", "-q", "-b", "mine", join(root, "card"));
  insertProject(t.db, { id: "rc-proj", path: root });
  for (const [sessionKey, policy] of Object.entries(CHATS)) insertTopic(t.db, { id: `t-${sessionKey}`, sessionKey, projectPath: root, policy });
  insertCard(t.db, { id: "rc-card-1", projectId: "rc-proj", topicId: "t-rc-card" });
  insertCard(t.db, { id: "rc-card-2", projectId: "rc-proj", topicId: "t-rc-ask-card" });
});
afterAll(async () => {
  // The commands started here are real: the leased push still writes under `root` while it runs.
  const alive = () => [...runningScripts.values()].filter((run) => run.projectPath.startsWith(root));
  while (alive().length) await Bun.sleep(20);
  flushState(); // a pending save of the registry must land before the folder of the database goes
  t.close();
  // A git process still closing may take a file away under the walk.
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { modelSays = "ALLOW\nnormal work"; });

function context() {
  return {
    db: t.db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: (req: Request) => req.json(),
    matchRoute: (pathname: string, pattern: string) => {
      const m = new RegExp(`^${pattern.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`).exec(pathname);
      return m ? { ...m.groups } : null;
    },
    broadcastToAll: () => {},
    getTopicBySessionKey: (key: string) => (key in CHATS ? { id: `t-${key}`, sessionKey: key } : null),
    saveSingleTopic: () => {},
    resolveTopicCwd: () => root,
    updateToolCallFields: () => {},
  } as never;
}

async function post(router: ReturnType<typeof createProcessesRouter>, path: string, body: unknown) {
  const req = new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const url = new URL(req.url);
  const res = (await router(req, url, url.pathname, "POST"))!;
  return { status: res.status, ...(await res.json() as { error?: string; processId?: string; decision?: string; cancelled?: boolean; reason?: string; pending?: boolean }) };
}
const start = (sk: string, command: string, cwd?: string) =>
  post(createProcessesRouter(context(), { productionRoot: live }), `/api/sessions/${sk}/commands/run`, { command, cwd, wake: false });
const permit = (sk: string, command: string, cwd?: string, toolName = TOOL, toolUseId = `rc-${++seq}`) =>
  post(createPermissionRouter(context(), {
    productionRoot: live,
    comment: () => "c-1",
    reviewAsk: async (prompt) => { modelCalls++; lastPrompt = prompt; return modelSays; },
  }), `/api/sessions/${sk}/permission`, { toolName, input: { command, ...(cwd ? { cwd } : {}) }, toolUseId, legMs: 50 });

/** A switch in the checkout the server runs from, two rewriting pushes, a kill that matches too much. */
const refused = () => [`git -C ${live} switch other`, push("origin +main"), push("--mirror"), "pkill node -f"];

describe("PERMPOL-03 run_command at the start of the process", () => {
  test.each(["rc-chat", "rc-card", "rc-acts", "rc-ask", "rc-ask-card"])("%s: a fixed refusal, and nothing starts", async (sk) => {
    for (const command of refused()) {
      const out = await start(sk, command);
      expect([command, out.status, out.processId]).toEqual([command, 403, undefined]);
      expect(out.error).toStartWith(`permission for ${TOOL} refused by a fixed rule: `);
    }
    expect(branchOf(live)).toBe("main");
  });

  test("a free chat keeps the refusal on the server's checkout", async () => {
    expect((await start("rc-free", refused()[0]!)).status).toBe(403);
    expect(branchOf(live)).toBe("main");
  });

  test.each(["rc-acts", "rc-free"])("%s: the code handed to a shell is read as the line it is, past `-c` and its options", async (sk) => {
    for (const code of [`git -C ${live} switch other`, "pkill node -f"]) {
      for (const line of [`bash -c '${code}'`, `bash -c -- '${code}'`, `env bash -o pipefail -c -- "${code}"`, `(true; sh -ec '${code}')`, `eval '${code}'`, `bash -c "sh -c '${code}'"`]) {
        expect([line, (await start(sk, line)).status]).toEqual([line, 403]);
      }
    }
    expect((await start(sk, `cd ${live} && bash -c 'git switch other'`)).status).toBe(403);
    expect(branchOf(live)).toBe("main");
    expect((await start(sk, "bash -c -- 'true && true'")).status).toBe(200);
  });

  test("the folder judged is the one the command runs in", async () => {
    expect((await start("rc-acts", "git switch other", "live")).status).toBe(403);
    expect(branchOf(live)).toBe("main");
  });

  test.each(Object.keys(CHATS))("%s: ordinary work starts, and no model is asked here", async (sk) => {
    const before = modelCalls;
    for (const [command, cwd] of [["true", undefined], ["pwd", "sub"]] as const) {
      const out = await start(sk, command, cwd);
      expect([out.status, typeof out.processId]).toEqual([200, "string"]);
    }
    expect(modelCalls).toBe(before);
  });
});

describe("PERMPOL-03 run_command on the permission request", () => {
  test.each(["rc-chat", "rc-card"])("%s: refused before any consent, and no model is asked", async (sk) => {
    addToolGrant(TOOL);
    const before = modelCalls;
    for (const command of refused()) expect([command, (await permit(sk, command)).cancelled]).toEqual([command, true]);
    expect((await permit(sk, "git switch other", "live")).cancelled).toBe(true);
    expect(modelCalls).toBe(before);
    t.db.run("DELETE FROM tool_grants");
  });

  test("a harmless read passes at once in the agent's folder, and is judged in another one", async () => {
    const before = modelCalls;
    expect((await permit("rc-card", "ls sub | head -3")).decision).toBe("allow");
    expect(modelCalls).toBe(before);
    expect((await permit("rc-card", "git status", "live")).decision).toBe("allow");
    expect(modelCalls).toBe(before + 1);
    expect(lastPrompt).toContain(`Working folder: ${live}`);
  });

  test("a build is judged once in all: on the request, not again at its start", async () => {
    addToolGrant(TOOL);
    const before = modelCalls;
    expect((await permit("rc-card", "true && true")).decision).toBe("allow");
    expect((await start("rc-card", "true && true")).status).toBe(200);
    expect(modelCalls).toBe(before + 1);
    t.db.run("DELETE FROM tool_grants");
  });

  test("a flag stops it on a card, and asks the person in a chat", async () => {
    modelSays = "FLAG\nneeds a person";
    expect((await permit("rc-card", "node deploy.js")).cancelled).toBe(true);
    expect((await permit("rc-chat", "node deploy.js", undefined, TOOL, "rc-flag")).pending).toBe(true);
    cancelPermission("rc-chat", "rc-flag");
  });

  test("where no reviewer sits, it starts without asking anybody", async () => {
    for (const sk of ["rc-acts", "rc-free"]) expect((await permit(sk, "bun run build")).decision).toBe("allow");
  });

  test.each(["rc-ask", "rc-ask-card"])("%s: «always ask» puts the same question as Bash", async (sk) => {
    for (const tool of ["Bash", TOOL]) {
      const out = await permit(sk, "bun run build", undefined, tool, `${sk}-${tool}`);
      expect([tool, out.decision, out.pending]).toEqual([tool, undefined, true]);
      cancelPermission(sk, `${sk}-${tool}`);
    }
  });

  test("a consent the person saved still answers for them under «always ask»", async () => {
    addToolGrant(TOOL);
    expect((await permit("rc-ask", "bun run build")).decision).toBe("allow");
    t.db.run("DELETE FROM tool_grants");
  });

  test("the shell of a Monitor is judged like Bash", async () => {
    expect((await permit("rc-card", refused()[0]!, undefined, "Monitor")).cancelled).toBe(true);
  });
});

test("PERMPOL-03 a leased push starts once after the reviewer allowed it, and never without", async () => {
  const leased = push("--force-with-lease origin mine");
  expect((await start("rc-card", leased, "card")).status).toBe(403);
  expect((await permit("rc-card", leased, "card")).decision).toBe("allow");
  expect((await start("rc-card", leased, "card")).status).toBe(200); // its remote is a folder of this test
  expect((await start("rc-card", leased, "card")).status).toBe(403);
  expect((await start("rc-acts", leased, "card")).status).toBe(403);
});
