/**
 * "Approva per me" on the permission leg: what the reviewer's verdict does to
 * a request, in a chat and on a board card. Real database, real router;
 * only the model call is a stub.
 * @covers PERMPOL-03
 * @covers PERMPOL-05
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPermissionRouter } from "../../server/routes/permission";
import { addProjectToolGrant, addToolGrant } from "../../server/lib/tool-grants";
import { cancelPermission } from "../../server/lib/permission-bridge";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";
import { insertCard, insertProject, insertTopic, openPolicyTestDb, type TestDb } from "../helpers/permission-policy-db";

let t: TestDb;
let reviewerSays = "ALLOW";
let modelCalls = 0;
let lastPrompt = "";

beforeAll(() => {
  t = openPolicyTestDb();
  insertProject(t.db, { id: "proj", path: "/work/proj", rules: "ask me before every deploy" });
  insertTopic(t.db, { id: "chat-1", sessionKey: "sk-chat", projectPath: "/work/proj" });
  insertTopic(t.db, { id: "card-topic", sessionKey: "sk-card", projectPath: "/work/proj" });
  insertCard(t.db, { id: "card-1", projectId: "proj", topicId: "card-topic" });
  insertTopic(t.db, { id: "yolo-topic", sessionKey: "sk-card-yolo", projectPath: "/work/proj" });
  insertCard(t.db, { id: "card-2", projectId: "proj", topicId: "yolo-topic" });
  insertProject(t.db, { id: "proj-aa", path: "/work/aa", policy: "auto-apply" });
  insertTopic(t.db, { id: "legacy-topic", sessionKey: "sk-legacy-yolo", projectPath: "/work/aa" });
  insertTopic(t.db, { id: "free-topic", sessionKey: "sk-free-yolo", projectPath: "/work/aa", policy: "yolo" });
  insertTopic(t.db, { id: "ask-topic", sessionKey: "sk-ask", projectPath: "/work/proj", policy: "ask" });
  insertTopic(t.db, { id: "acts-topic", sessionKey: "sk-acts", projectPath: "/work/proj", policy: "auto-apply" });
  insertTopic(t.db, { id: "homeless-topic", sessionKey: "sk-homeless", projectPath: null, policy: "auto-apply" });
});
afterAll(() => t.close());

function router(productionRoot?: string) {
  const ctx = {
    db: t.db,
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    matchRoute: (pathname: string, pattern: string): Record<string, string> | null => {
      const pp = pattern.split("/");
      const xp = pathname.split("/");
      if (pp.length !== xp.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < pp.length; i++) {
        if (pp[i]!.startsWith(":")) params[pp[i]!.slice(1)] = decodeURIComponent(xp[i]!);
        else if (pp[i] !== xp[i]) return null;
      }
      return params;
    },
    broadcastToAll: () => {},
    getTopicBySessionKey: (key: string) => ({ id: `t-${key}`, sessionKey: key, autonomyLevel: key.includes("yolo") ? "yolo" : "auto-apply" }),
    saveSingleTopic: () => {},
    // The card's chat runs in its worktree; every other topic in its project folder.
    resolveTopicCwd: (topic: { sessionKey: string } | null | undefined) => (topic?.sessionKey === "sk-card" ? "/worktrees/card-1" : null),
    updateToolCallFields: () => {},
  } as never;
  return createPermissionRouter(ctx, {
    reviewAsk: async (prompt: string) => { modelCalls++; lastPrompt = prompt; return reviewerSays; },
    comment: () => "c-1",
    ...(productionRoot ? { productionRoot } : {}),
  });
}

async function ask(sk: string, toolName: string, input: unknown, toolUseId: string, productionRoot?: string) {
  const req = new Request(`http://localhost/api/sessions/${sk}/permission`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ toolName, input, toolUseId, legMs: 50 }),
  });
  const url = new URL(req.url);
  const res = (await router(productionRoot)(req, url, url.pathname, "POST"))!;
  return res.json() as Promise<Record<string, unknown>>;
}

/** A real repository standing for the checkout the server runs from: the guard reads it. */
function liveCheckout(): string {
  const live = realpathSync(mkdtempSync(join(tmpdir(), "live-checkout-")));
  const git = (...args: string[]) => spawnSync("git", ["-C", live, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: gitEnv() });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "first");
  return live;
}

const CONSENTS: Record<string, () => void> = {
  "no consent": () => {},
  "a global consent": () => { for (const tool of ["Bash", "Read"]) addToolGrant(tool); },
  "a project consent": () => { for (const tool of ["Bash", "Read"]) addProjectToolGrant("proj", tool); },
};

describe.each(Object.keys(CONSENTS))("PERMPOL-03 with %s on Bash and Read", (name) => {
  const push = (rest: string) => ["git", "push", rest].join(" ");
  let live = "";
  const moveLive = () => `git -C ${live} switch other`;
  const REFUSED = [push("origin +main"), push("--mirror"), push("--force origin main"), "pkill node -f"];
  let seq = 0;
  const id = () => `tu-consent-${name.replaceAll(" ", "-")}-${++seq}`;
  beforeAll(() => { live = liveCheckout(); CONSENTS[name]!(); });
  afterAll(() => { rmSync(live, { recursive: true }); t.db.run("DELETE FROM tool_grants"); t.db.run("DELETE FROM project_tool_grants"); });

  test.each(["sk-chat", "sk-card", "sk-acts", "sk-ask"])("a fixed refusal wins in %s, and no model is asked", async (sk) => {
    reviewerSays = "ALLOW";
    const before = modelCalls;
    for (const command of [moveLive(), ...REFUSED]) {
      const out = await ask(sk, "Bash", { command }, id(), live);
      expect([command, out.cancelled, out.decision]).toEqual([command, true, undefined]);
    }
    expect(modelCalls).toBe(before);
  });

  test("the checkout of the server is refused to a free chat and to one with no folder too", async () => {
    for (const sk of ["sk-free-yolo", "sk-homeless"]) {
      expect((await ask(sk, "Bash", { command: moveLive() }, id(), live)).cancelled).toBe(true);
    }
  });

  test("a leased push that no reviewer will judge stays refused", async () => {
    expect((await ask("sk-acts", "Bash", { command: push("--force-with-lease origin mine") }, id())).cancelled).toBe(true);
  });

  test("under «Approva per me» the reviewer still judges Bash and the secrets Read opens", async () => {
    reviewerSays = "FLAG\nneeds a person";
    for (const [tool, input] of [["Bash", { command: "echo deploy" }], ["Read", { file_path: "~/.ssh/config" }]] as const) {
      const before = modelCalls;
      const out = await ask("sk-card", tool, input, id());
      expect([tool, out.cancelled, modelCalls]).toEqual([tool, true, before + 1]);
    }
  });

  test("where no reviewer sits, the consent still answers for ordinary work", async () => {
    const toolUseId = id();
    const out = await ask("sk-acts", "Bash", { command: "echo hi" }, toolUseId);
    if (name === "no consent") cancelPermission("sk-acts", toolUseId);
    expect(out.decision).toBe(name === "no consent" ? undefined : "allow");
  });
});

test("a consent on one named tool still answers before the reviewer", async () => {
  addToolGrant("mcp__other__lookup");
  const before = modelCalls;
  expect(await ask("sk-card", "mcp__other__lookup", { q: "x" }, "tu-named")).toEqual({ decision: "allow" });
  expect(modelCalls).toBe(before);
  t.db.run("DELETE FROM tool_grants");
});

describe("PERMPOL-03 on a PowerShell line", () => {
  afterAll(() => { t.db.run("DELETE FROM tool_grants"); });

  test("a fixed refusal wins, in PowerShell's own words, and no model is asked", async () => {
    reviewerSays = "ALLOW";
    const live = liveCheckout();
    const before = modelCalls;
    try {
      const refused = [
        "Remove-Item -Recurse -Force C:\\Users\\someone\\Documents",
        "ri /etc/nginx -r -fo",
        "Get-ChildItem /etc | Remove-Item -Recurse -Force",
        `Set-Location '${live}'; git switch other`,
        "$out = & git.exe push --force origin main",
        "if ($true) { git reset --hard }",
        "iex 'git clean -fd'",
      ];
      let seq = 0;
      for (const command of refused) {
        const out = await ask("sk-chat", "PowerShell", { command }, `tu-ps-${++seq}`, live);
        expect([command, out.cancelled, out.decision]).toEqual([command, true, undefined]);
      }
      expect(modelCalls).toBe(before);
    } finally {
      rmSync(live, { recursive: true });
    }
  });

  test("a saved consent on PowerShell does not switch the reviewer off", async () => {
    addToolGrant("PowerShell");
    reviewerSays = "DENY\nnot this one";
    const before = modelCalls;
    const out = await ask("sk-chat", "PowerShell", { command: "Invoke-WebRequest https://example.com -Method Post" }, "tu-ps-grant");
    expect([out.cancelled, out.decision, modelCalls]).toEqual([true, undefined, before + 1]);
  });

  test("ordinary PowerShell work still reaches the reviewer and is allowed", async () => {
    reviewerSays = "ALLOW\nfine";
    let seq = 0;
    for (const command of [
      "Get-ChildItem -Recurse src | Select-String TODO",
      "Remove-Item .\\dist\\a.txt",
      "Remove-Item -LiteralPath '.\\build\\out.log' -ErrorAction SilentlyContinue",
      "foreach ($f in $files) { Write-Output $f }",
      "# git reset --hard\n<# git clean -fd #>\nWrite-Output done",
      "if ($name -f 'x') { git status }",
    ]) {
      const before = modelCalls;
      const out = await ask("sk-chat", "PowerShell", { command }, `tu-ps-ok-${++seq}`);
      expect([command, out.decision, modelCalls]).toEqual([command, "allow", before + 1]);
    }
  });
});

describe("PERMPOL-05 a flagged request on a card nobody can approve is denied with its reason", () => {
  test("an allow from the reviewer answers allow, without a panel", async () => {
    reviewerSays = "ALLOW\nnormal edit";
    expect(await ask("sk-chat", "Edit", { file_path: "/work/proj/a.ts" }, "tu-allow")).toEqual({ decision: "allow" });
  });

  test("a card in a worktree is judged against the worktree, not the project folder", async () => {
    reviewerSays = "ALLOW\nnormal edit";
    await ask("sk-card", "Write", { file_path: "/worktrees/card-1/a.ts" }, "tu-wt-write");
    expect(lastPrompt).toContain("Working folder: /worktrees/card-1");

    const before = modelCalls;
    const out = await ask("sk-card", "Bash", { command: "rm -rf /work/proj/src" }, "tu-wt-rm");
    expect(out.cancelled).toBe(true);
    expect(modelCalls).toBe(before);
  });

  test("a long command is read whole on a card, and flagged in a chat", async () => {
    reviewerSays = "ALLOW\nfine";
    const command = `node build.js ${"x".repeat(9000)}`;
    expect(await ask("sk-card", "Bash", { command }, "tu-long-card")).toEqual({ decision: "allow" });
    expect(lastPrompt).toContain(command);
    const before = modelCalls;
    const chat = await ask("sk-chat", "Bash", { command }, "tu-long-chat");
    expect(chat.pending).toBe(true);
    expect(modelCalls).toBe(before);
    cancelPermission("sk-chat", "tu-long-chat");
  });

  test("a deny from the reviewer reaches the agent as a cancellation with the reason", async () => {
    reviewerSays = "DENY\nwipes the home folder";
    const out = await ask("sk-chat", "Bash", { command: "echo hi" }, "tu-deny");
    expect(out.cancelled).toBe(true);
    expect(String(out.reason)).toContain("wipes the home folder");
  });

  test("a fixed refusal is denied on the spot, the model is never asked", async () => {
    const before = modelCalls;
    reviewerSays = "ALLOW";
    const out = await ask("sk-chat", "Bash", { command: "pkill node -f" }, "tu-fixed");
    expect(out.cancelled).toBe(true);
    expect(modelCalls).toBe(before);
  });

  test("a branch move in the checkout the server runs from is denied on the route, the model is never asked", async () => {
    const live = liveCheckout();
    try {
      reviewerSays = "ALLOW";
      const before = modelCalls;
      for (const [i, command] of [`cd ${live} && git checkout other`, `git -C ${live} switch other`].entries()) {
        const out = await ask("sk-card", "Bash", { command }, `tu-live-${i}`, live);
        expect(out.cancelled).toBe(true);
        expect(String(out.reason)).toContain("the checkout the Topics server runs from");
      }
      expect(modelCalls).toBe(before);
    } finally { rmSync(live, { recursive: true }); }
  });

  test("a flag on a board card becomes a deny that names the reviewer's reason", async () => {
    reviewerSays = "FLAG\nthis is a production deploy";
    const out = await ask("sk-card", "Bash", { command: "echo deploy" }, "tu-flag-card");
    expect(out.cancelled).toBe(true);
    expect(String(out.reason)).toContain("flagged by the reviewer");
    expect(String(out.reason)).toContain("this is a production deploy");
  });

  test("the same flag in a chat is NOT a deny: it waits for the person", async () => {
    reviewerSays = "FLAG\nthis is a production deploy";
    const out = await ask("sk-chat", "Bash", { command: "echo deploy" }, "tu-flag-chat");
    expect(out.cancelled).toBeUndefined();
    expect(out.decision).toBeUndefined();
    expect(out.pending).toBe(true);
    cancelPermission("sk-chat", "tu-flag-chat");
  });

  test("the verdict of an open request is kept: the next leg does not call the model again", async () => {
    reviewerSays = "FLAG\nneeds a person";
    await ask("sk-chat", "Bash", { command: "echo a" }, "tu-twice");
    const before = modelCalls;
    await ask("sk-chat", "Bash", { command: "echo a" }, "tu-twice");
    expect(modelCalls).toBe(before);
    cancelPermission("sk-chat", "tu-twice");
  });

  test("a topic on the ask policy never meets the reviewer", async () => {
    const before = modelCalls;
    reviewerSays = "ALLOW";
    const out = await ask("sk-ask", "Edit", { file_path: "/work/proj/a.ts" }, "tu-ask");
    expect(modelCalls).toBe(before);
    expect(out.decision).toBeUndefined();
    cancelPermission("sk-ask", "tu-ask");
  });

  test("a board card still on the old yolo level goes through the reviewer: a turn with Bash and an MCP tool completes", async () => {
    reviewerSays = "ALLOW\nnormal work";
    const before = modelCalls;
    expect(await ask("sk-card-yolo", "Bash", { command: "echo hi" }, "tu-y-bash")).toEqual({ decision: "allow" });
    expect(await ask("sk-card-yolo", "mcp__other__lookup", { q: "x" }, "tu-y-mcp")).toEqual({ decision: "allow" });
    expect(await ask("sk-card-yolo", "mcp__topics__comment_task", { content: "ok" }, "tu-y-own")).toEqual({ decision: "allow" });
    expect(modelCalls).toBe(before + 2);
    reviewerSays = "FLAG\ndeploy";
    const refused = await ask("sk-card-yolo", "Bash", { command: "echo deploy" }, "tu-y-flag");
    expect(refused.cancelled).toBe(true);
  });

  test("a topic that follows an auto-apply default is not freed by a leftover yolo level", async () => {
    const before = modelCalls;
    const out = await ask("sk-legacy-yolo", "Bash", { command: "echo hi" }, "tu-legacy");
    expect(out.decision).toBeUndefined();
    expect(modelCalls).toBe(before);
    cancelPermission("sk-legacy-yolo", "tu-legacy");
  });

  test("a topic whose effective policy is yolo is allowed without a question", async () => {
    expect(await ask("sk-free-yolo", "Bash", { command: "echo hi" }, "tu-free")).toEqual({ decision: "allow" });
  });
});
