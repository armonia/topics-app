/**
 * `channels:changed`: the frame that makes the windows ask again for the
 * channels of a project, out of the channel service's own file.
 *
 * @covers RUSTSRV-01
 * @covers CHANNEL-ROW-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

let target: Target;
let service: Database;
beforeAll(async () => {
  target = await startTarget();
  const home = join(target.home, "Library/Application Support/jarvis-channels");
  mkdirSync(home, { recursive: true });
  service = new Database(join(home, "channels.sqlite"));
  service.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, channel TEXT, status TEXT, created INTEGER, text TEXT, meta TEXT)");
  service.run("INSERT INTO turns VALUES (1, '1001', NULL, 'discord', 'pending', 1, 'hello', '{}')");

  const path = join(target.home, "projects/linked");
  mkdirSync(path, { recursive: true });
  const made = await fetch(`${target.base}/api/projects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, name: "Linked" }) });
  expect(made.status).toBeLessThan(300);
}, 120_000);
afterAll(async () => { service?.close(); await target?.stop(); }, 60_000);

test("a linked channel that moves is told to the windows, one that is not linked is not", async () => {
  const told: { type: string; at: number }[] = [];
  const socket = new WebSocket(`${target.wsBase}/ws`);
  socket.binaryType = "arraybuffer";
  socket.onmessage = ({ data }) => {
    const frame = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
    if (frame?.type === "channels:changed") told.push(frame);
  };
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  const until = async (count: number) => {
    for (const end = Date.now() + 15_000; told.length < count && Date.now() < end;) await Bun.sleep(100);
    expect(told.length).toBeGreaterThanOrEqual(count);
  };

  // Longer than a beat: no project has a channel yet.
  await Bun.sleep(4_000);
  expect(told).toEqual([]);

  // Straight into the server's own file: linking a channel is a person's signed act.
  const db = new Database(join(target.dataDir, "topics.db"));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("INSERT INTO project_channels (project_id, chat, created_at) SELECT id, '1001', '2026-01-01T00:00:00.000Z' FROM projects WHERE name = 'Linked'");
  expect(db.query("SELECT count(*) AS n FROM project_channels").get()).toEqual({ n: 1 });
  db.close();
  await until(1);
  expect(told[0]).toEqual({ type: "channels:changed", at: expect.any(Number) });

  const before = told.length;
  service.run("UPDATE turns SET status = 'done' WHERE id = 1");
  await until(before + 1);
  socket.close();
}, 60_000);
