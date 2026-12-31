/**
 * `GET /api/machines` names the primary: who commands, since when (as a number) and which
 * machine is this one, so the tray menu never parses a date or guesses. `state()` always answers
 * an object, never `null`: with no primary ever chosen `primaryMachineId` inside it is `null`,
 * which is the real contract the tray's `primary_nodes` reads (an empty string or absent id, not
 * an absent `primary` key).
 * @covers MACHINE-12
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createMachinesRouter } from "./machines";
import { initPrimaryRole } from "../../scripts/lib/db/primary-role";
import { createMachineStore } from "../services/machine-store";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import type { AppContext } from "../types";

const migration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

async function listMachines(): Promise<{ machines: Array<{ lastHeartbeatMs: number | null }>; primary: { primaryMachineId: string; epoch: number; sinceMs: number | null } | null; localMachineId: string }> {
  const ctx = {
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
    machineStore: {
      list: () => [{ id: "m-local", lastHeartbeatAt: "2026-11-28T10:00:00.000Z" }, { id: "m-x", lastHeartbeatAt: "not a date" }],
      upsertLocal: () => ({ id: "m-local" }),
      getLocal: () => ({ id: "m-local" }),
    },
    STATE_DIR: tmpdir(),
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
    readJSON: async () => null,
    matchRoute: () => null,
    broadcastToAll: () => {},
    requestIdentity: () => ({ role: "owner", deviceId: null }),
  } as unknown as AppContext;
  const req = new Request("http://localhost/api/machines");
  const res = await createMachinesRouter(ctx)(req, new URL(req.url), "/api/machines", "GET");
  return res!.json();
}

describe("GET /api/machines and the primary", () => {
  test("carries the chosen primary with its start as a number and the local machine id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "machines-primary-"));
    dirs.push(dir);
    const db = new Database(":memory:");
    db.exec(migration);
    const role = initPrimaryRole({ db, stateFile: join(dir, "primary-state.json"), localMachineId: () => "m-local", now: () => "2026-11-28T09:00:00.000Z" });
    role.adopt({ primaryMachineId: "m-local", epoch: 2 });
    const body = await listMachines();
    expect(body.primary).toMatchObject({ primaryMachineId: "m-local", epoch: 2, sinceMs: Date.parse("2026-11-28T09:00:00.000Z") });
    expect(body.localMachineId).toBe("m-local");
    expect(body.machines.map((m) => m.lastHeartbeatMs)).toEqual([Date.parse("2026-11-28T10:00:00.000Z"), null]);
  });

  test("still answers 200 under the primary-switch fence (query_only ON), with no write", async () => {
    const db = new Database(":memory:");
    for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
    const machineStore = createMachineStore(db, process.cwd());
    const local = machineStore.upsertLocal();
    db.run("PRAGMA query_only = ON");
    const ctx = {
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
      machineStore,
      STATE_DIR: tmpdir(),
      errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
      readJSON: async () => null,
      matchRoute: () => null,
      broadcastToAll: () => {},
      requestIdentity: () => ({ role: "owner", deviceId: null }),
    } as unknown as AppContext;
    const req = new Request("http://localhost/api/machines");
    const res = await createMachinesRouter(ctx)(req, new URL(req.url), "/api/machines", "GET");
    expect(res!.status).toBe(200);
    const body = await res!.json() as { localMachineId: string };
    expect(body.localMachineId).toBe(local.id);
  });

  test("no primary ever chosen: the object stays, only `primaryMachineId` is null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "machines-primary-none-"));
    dirs.push(dir);
    const db = new Database(":memory:");
    db.exec(migration);
    initPrimaryRole({ db, stateFile: join(dir, "primary-state.json"), localMachineId: () => "m-local", now: () => "2026-11-28T09:00:00.000Z" });
    const body = await listMachines();
    expect(body.primary).toMatchObject({ primaryMachineId: null, sinceMs: null });
  });
});
