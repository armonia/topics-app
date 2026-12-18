/**
 * `spawn_agent` aimed at a working directory that no longer exists, through the
 * real terminal router. Bun reports a missing cwd as `ENOENT posix_spawn 'git'`
 * (it reads like a PATH problem), and that used to escape `runGit` as an
 * exception and surface as HTTP 500. The call must answer a 4xx naming the folder.
 * @covers SUBAGENT-36
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir, installDaemonToken } from "./helpers";
import { startFakeClaudeBridge, type FakeBridge } from "./helpers/fake-claude-bridge";
import { _setClaudeSessionsDirForTests } from "../../server/lib/claude-live-session";
import type { AppContext, Topic } from "../../server/types";

const ROOT = testTmpDir("subagent-missing-cwd");
const SOCKET_PATH = `${ROOT}/b.sock`;
const PROJECT = `${ROOT}/proj`;
const TOPIC_ID = "5a738995-0000-4000-8000-000000000002";
const PARENT = `topic:${TOPIC_ID}`;
let TOKEN = "";
let bridge: FakeBridge;
let ctx: AppContext;
let router: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null> | Response | null;

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.mkdirSync(`${ROOT}/cli-sessions`, { recursive: true });
  _setClaudeSessionsDirForTests(`${ROOT}/cli-sessions`);
  delete process.env.TOPICS_DISABLE_PTY_BRIDGE;
  delete process.env.TOPICS_EMBEDDED;
  TOKEN = installDaemonToken();
  bridge = await startFakeClaudeBridge(ROOT, SOCKET_PATH);
  ctx = await createTestAppContext();
  const now = new Date().toISOString();
  ctx.saveSingleTopic({
    id: TOPIC_ID, name: "Sunshine", slug: "sunshine", parentId: null, links: [], sessionKey: PARENT,
    color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, projectPath: PROJECT,
  } as Topic);
  const terminal = await import("../../server/routes/terminal");
  const bridgeSocketMod = await import("../../server/routes/terminal-bridge-socket");
  terminal.disconnectBridge();
  bridgeSocketMod._setPtyBridgeSocketPath(SOCKET_PATH);
  router = terminal.createTerminalRouter(ctx) as typeof router;
}, 30_000);

afterAll(async () => {
  const terminal = await import("../../server/routes/terminal");
  const bridgeSocketMod = await import("../../server/routes/terminal-bridge-socket");
  process.env.TOPICS_DISABLE_PTY_BRIDGE = "1";
  terminal.disconnectBridge();
  bridgeSocketMod._setPtyBridgeSocketPath(null);
  await bridge?.close();
  bridge?.cleanup();
  _setClaudeSessionsDirForTests(null);
  await cleanupTestDataDir(ROOT);
});

test("spawn with a cwd that does not exist answers a 4xx naming the folder, never a 500", async () => {
  const missing = join(ROOT, "gone-folder");
  const url = new URL(`http://h/api/sessions/${encodeURIComponent(PARENT)}/agents/spawn`);
  const res = await router(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-daemon-token": TOKEN },
    body: JSON.stringify({ prompt: "x", name: "ghost", cwd: missing }),
  }), url, url.pathname, "POST");
  expect(res).not.toBeNull();
  expect(res!.status).toBeGreaterThanOrEqual(400);
  expect(res!.status).toBeLessThan(500);
  expect(await res!.text()).toContain(missing);
});
