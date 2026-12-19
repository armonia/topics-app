/**
 * The server boot wires the channels CI watch: a red run of channels.yml on main
 * becomes a card on the board of the security-alerts setting, through the real
 * `startMachineHealth`, with the setting holding the board id of the project.
 *
 * @covers SEC-01
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, mock, test } from "bun:test";
import { projectIdForPath } from "../../shared/board-base";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { freshDb, PID } from "../services/tasks-test-db";

const dir = mkdtempSync(join(tmpdir(), "channels-wiring-"));
const board = projectIdForPath(dir);
// Copy the exports one by one: the live namespace is updated in place by mock.module and would restore nothing.
const realSettings = { ...(await import("../services/app-settings")) };
mock.module("../services/app-settings", () => ({ getAppSettings: () => ({ securityAlertsProjectId: board }) }));
// The health round is not under test: it must not probe this machine.
const realHealth = { ...(await import("../lib/machine-health")) };
mock.module("../lib/machine-health", () => ({ ...realHealth, createMachineHealth: () => ({ tick: async () => {} }) }));
const { startMachineHealth } = await import("./machine-health");

afterAll(() => {
  mock.module("../services/app-settings", () => realSettings);
  mock.module("../lib/machine-health", () => realHealth);
  rmSync(dir, { recursive: true, force: true });
});

test("startMachineHealth reads channels.yml on main and opens the red card on the board", async () => {
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, ".github", "workflows", "channels.yml"), "name: channels\n");
  execFileSync("git", ["-C", dir, "init", "-q"], { env: gitEnv() });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/o/r.git"], { env: gitEnv() });
  const db = freshDb();
  db.run("INSERT INTO projects (id, path) VALUES (?, ?)", [PID, dir]);
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ workflow_runs: [{ id: 9, conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/9" }] }), { status: 200 });
  }) as unknown as typeof fetch;
  process.env.TOPICS_TEST_BOOT_TIMER_MS = "1";
  try {
    startMachineHealth({ db, APP_DATA_DIR: dir, broadcastToAll: () => {}, machineStore: { upsertLocal: () => ({ id: "m", name: "m" }), list: () => [], get: () => null } } as never);
    const deadline = Date.now() + 8000;
    const read = () => db.query("SELECT project_id, text FROM tasks WHERE claude_task_id LIKE 'security:channels-ci%'").all();
    while (read().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(read()).toEqual([{ project_id: board, text: "Channels CI is red on main" }]);
    expect(urls.some((u) => u.includes("/workflows/channels.yml/runs") && u.includes("branch=main"))).toBe(true);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.TOPICS_TEST_BOOT_TIMER_MS;
  }
});
