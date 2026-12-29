import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { projectIdForPath } from "../services/tasks";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx } from "./tasks-test-support";

const SCRIPTS = join(import.meta.dir, "../../services/channels/scripts");
const PYTHON = process.platform === "win32" ? "python" : "python3";
const root = testTmpDir("channels-reliability");
const channelDbPath = join(root, "channels.sqlite");
const boardStatePath = join(root, "board-state.json");
const project = projectIdForPath("/proj/reliability");
const fixture = `
import sqlite3, sys
sys.path.insert(0, sys.argv[1])
from test_reliability import SCHEMA
with sqlite3.connect(sys.argv[2]) as db:
    db.executescript(SCHEMA)
`;

let db: Database;
let channelDb: Database;
let server: ReturnType<typeof Bun.serve>;
let boardOffline = false;
let malformedBoardResponse = false;

beforeAll(() => {
  setupTestDataDir(join(root, "data"));
  const init = Bun.spawnSync([PYTHON, "-IB", "-c", fixture, SCRIPTS, channelDbPath]);
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  channelDb = new Database(channelDbPath);
  db = freshDb();
  const router = createTasksRouter(makeCtx(db, []));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      if (boardOffline) return new Response("board unavailable", { status: 503 });
      if (malformedBoardResponse) return Response.json([]);
      const url = new URL(req.url);
      return (await router(req, url, url.pathname, req.method)) ?? new Response("no route", { status: 404 });
    },
  });
});

afterAll(async () => {
  server?.stop(true);
  channelDb?.close();
  db?.close();
  await cleanupTestDataDir(root);
});

async function runThresholds(exitCode: number) {
  const proc = Bun.spawn([
    PYTHON, "-IB", join(SCRIPTS, "reliability.py"), "--thresholds", "--max-rows", "0",
    "--db", channelDbPath, "--config", join(root, "config.json"),
    "--board", `http://127.0.0.1:${server.port}`, "--board-project", project,
    "--board-state", boardStatePath,
  ], { env: { ...process.env, NO_PROXY: "127.0.0.1", TOPICS_TOKEN: "" }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  expect(await proc.exited, out + err).toBe(exitCode);
  return { out, err };
}

// @covers CHANNELS-RELIABILITY-01

test("thresholds sync each red to the real board, close it on green and reuse it on recurrence", async () => {
  const hour = 3_600_000;
  const now = Date.now();
  channelDb.run(`INSERT INTO turns (id, key, channel, chat, chat_type, status, created, meta)
    VALUES (1, 'discord:fixture', 'discord', 'fixture', 'group', 'pending', ?, '{}')`, [now - hour]);
  channelDb.run("INSERT INTO promises (id, chat, created) VALUES (2, 'other', ?)", [now - 3 * hour]);
  const rows = () => db.query<{ id: string; fingerprint: string; status: string; human_ask: string | null }, []>(
    "SELECT id, fingerprint, status, human_ask FROM tasks ORDER BY fingerprint",
  ).all();

  await runThresholds(1);
  const first = rows();
  expect(first.map(({ fingerprint, status }) => [fingerprint, status])).toEqual([
    ["channel-reliability:promessa_senza_seguito", "review"],
    ["channel-reliability:turno_fermo", "review"],
  ]);
  expect(first[0].human_ask).toContain("Rosso dal");
  expect(first[1].human_ask).toContain("Rosso dal");
  await runThresholds(1);
  expect(rows()).toEqual(first);

  writeFileSync(boardStatePath, "{truncated");
  await runThresholds(1);
  expect(rows()).toEqual(first);
  expect(JSON.parse(readFileSync(boardStatePath, "utf8"))).toMatchObject({
    promessa_senza_seguito: { id: first[0].id },
    turno_fermo: { id: first[1].id },
  });

  // a second case on an open threshold rewrites its question and leaves the column alone
  channelDb.run("INSERT INTO promises (id, chat, created) VALUES (3, 'third', ?)", [now - 3 * hour]);
  await runThresholds(1);
  const grown = rows();
  expect(grown.map(({ id, status }) => [id, status])).toEqual(first.map(({ id, status }) => [id, status]));
  expect(grown[0].human_ask).toContain("2 promessa_senza_seguito (2, 3). Rosso dal");

  channelDb.run("UPDATE promises SET closed = ? WHERE id IN (2, 3)", [now]);
  await runThresholds(1);
  expect(rows().map(({ status }) => status)).toEqual(["done", "review"]);

  channelDb.run("UPDATE turns SET status = 'done' WHERE id = 1");
  channelDb.run("INSERT INTO log VALUES (?, 'testo_finale_privato', 'turno:1')", [now - hour + 60_000]);
  channelDb.run("INSERT INTO log VALUES (?, 'bg_registrati', 'turno:1')", [now - 60_000]);
  boardOffline = true;
  const { out, err } = await runThresholds(2);
  expect(out).toContain("Soglie: verde");
  expect(err).toContain("503");
  expect(rows().map(({ status }) => status)).toEqual(["done", "review"]);

  boardOffline = false;
  malformedBoardResponse = true;
  const invalid = await runThresholds(2);
  expect(invalid.err).toContain("Sincronizzazione");
  expect(rows().map(({ status }) => status)).toEqual(["done", "review"]);

  malformedBoardResponse = false;
  await runThresholds(0);
  expect(rows().map(({ status }) => status)).toEqual(["done", "done"]);

  channelDb.run("UPDATE turns SET status = 'pending' WHERE id = 1");
  malformedBoardResponse = true;
  const rejected = await runThresholds(2);
  expect(rejected.err).toContain("Sincronizzazione");
  expect(rejected.err).not.toContain("Traceback");
  malformedBoardResponse = false;
  await runThresholds(1);
  const recurring = rows();
  expect(recurring.map(({ id, status }) => [id, status])).toEqual([[first[0].id, "done"], [first[1].id, "review"]]);
  expect(recurring[1].human_ask).toContain("Rosso dal");
});
