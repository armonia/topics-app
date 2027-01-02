#!/usr/bin/env bun
/**
 * Shows THIS checkout as a live app on `$PORT`, without touching real data.
 *
 * It is the script a card's preview manager starts (`preview:worktree` in
 * package.json) from a freshly born worktree. Such a worktree has no built
 * `public/` and no `client/node_modules`, and `bun run start` there served the
 * 503 "Bundle not built yet" (14 cards photographed it) or read the machine's
 * real data. So:
 *
 *   1. the root and client dependencies, when missing (an install from bun's
 *      cache: no second copy on disk);
 *   2. the bundle built OUTSIDE the checkout (`build:client --out`), so
 *      `public/` is never left half empty;
 *   3. the isolated test server (`start-test-server.sh`: its own DATA_DIR,
 *      HOME, sockets and CLI stubs) on `$PORT`, serving that bundle;
 *   4. a made-up, standalone topic with a couple of messages, created through
 *      the server's own API, so the shot shows a chat instead of the first-run
 *      screen. Nothing real goes in.
 *
 * All output goes to stdout/stderr: when something breaks, the last lines end
 * up in the reason written on the card.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dirsMissingDeps } from "./preview-deps";
import { freshPreviewDataDir } from "./preview-data";
import { previewServerEnv } from "./preview-env";
import { seedPreviewData } from "./preview-seed";
import { pickPreviewView } from "../shared/preview-view";

const REPO_ROOT = resolve(import.meta.dir, "..");
const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port <= 0) {
  console.error("✗ preview-worktree: PORT missing or invalid");
  process.exit(2);
}

// Canonical root (/private/tmp on macOS): the server script compares it with real paths.
const root = join(realpathSync("/tmp"), `topics-preview-${port}`);
const bundleDir = join(root, "public");
mkdirSync(root, { recursive: true });

function step(label: string, cmd: string[], cwd: string): void {
  console.log(`▸ ${label}`);
  const res = spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit" });
  if (res.status !== 0) {
    console.error(`✗ ${label} failed (exit ${res.status ?? res.signal})`);
    process.exit(res.status || 1);
  }
}

// The page worth showing is announced through this file (see PreviewCommand.deepLinkFile).
// Removed first so a stale answer from an earlier run is never read.
const deepLinkFile = process.env.PREVIEW_DEEP_LINK_FILE;
if (deepLinkFile) rmSync(deepLinkFile, { force: true });

// Root first: the server imports from it, and the sweep that frees disk removes it too.
for (const dir of dirsMissingDeps(REPO_ROOT)) {
  step(`dependencies (${dir === REPO_ROOT ? "root" : "client"})`, ["bun", "install", "--frozen-lockfile"], dir);
}
step("client bundle", ["bun", "run", "scripts/build-client.ts", "--out", bundleDir], REPO_ROOT);

console.log(`▸ isolated server on :${port}`);
// Empty database on every start: the port is shared between cards (see preview-data.ts).
const dataDir = freshPreviewDataDir(root);
const server = spawn("bash", [join(REPO_ROOT, "scripts", "start-test-server.sh")], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: previewServerEnv(process.env, {
    BUN_PORT: String(port),
    DATA_DIR: dataDir,
    TOPICS_PUBLIC_DIR: bundleDir,
    // A card that changes the server has no program of its own here: see start-test-server.sh.
    TOPICS_PREVIEW_ANY_SERVER: "1",
    // The server ends with whoever started this script, not with this script:
    // `bun run` is a parent that can be killed alone, leaving the child alive.
    TOPICS_TEST_SERVER_OWNER_PID: String(process.ppid),
  }),
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => server.kill(sig));
server.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

const base = `http://127.0.0.1:${port}`;

/**
 * One seed call. A server that just opened its port is still warming up under
 * load: a 5xx or a stalled answer is retried with a growing pause instead of
 * ending the seed (a seed that stops announces nothing and costs the photo).
 * A 4xx is a real refusal and is thrown at once.
 */
async function api(method: string, path: string, body?: unknown): Promise<any> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
    try {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return await res.json().catch(() => ({}));
      lastError = new Error(`${method} ${path} answered ${res.status}`);
      if (res.status < 500) throw lastError;
    } catch (err) {
      if (err === lastError) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${method} ${path} failed`);
}

/** Waits for the server to answer, polling fast: the seed should land before anyone opens the page. */
async function waitForServer(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/system/status`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/**
 * Example data, all invented, and the page to photograph. The order of the
 * steps lives in `preview-seed.ts`, which is tested without a server: a failed
 * seed is reported and ignored, the preview still serves.
 */
/** Files this checkout changes against main, committed or not. Empty when git cannot tell. */
function changedFiles(): string[] {
  const git = (args: string[]) => spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf-8" });
  for (const base of ["origin/main", "main"]) {
    const mergeBase = git(["merge-base", "HEAD", base]);
    if (mergeBase.status !== 0) continue;
    const diff = git(["diff", "--name-only", mergeBase.stdout.trim()]);
    if (diff.status === 0) return diff.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  }
  return [];
}

async function seed(): Promise<void> {
  const view = pickPreviewView(changedFiles());
  console.log(`▸ view for this diff: ${view ?? "none"}`);
  const projectDir = join(root, "example-project");
  mkdirSync(projectDir, { recursive: true });
  await seedPreviewData({
    projectDir,
    api,
    // The line is for a run on the node, where the file stays remote (see onNode in preview-command.ts).
    announce: (deepLink) => { console.log(`TOPICS_PREVIEW_DEEP_LINK=${deepLink}`); if (deepLinkFile) writeFileSync(deepLinkFile, deepLink); },
  }, view);
}

if (await waitForServer(120_000)) {
  try { await seed(); } catch (err) { console.error(`▸ seed skipped: ${err instanceof Error ? err.message : err}`); }
}
