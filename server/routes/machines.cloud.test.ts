/**
 * `GET /api/machines` tells what the «Cloud Claude» node has: live sessions, GB in use, free seats,
 * total GB and, when it is off, why. Only the cloud row carries it.
 * @covers KANBAN-76
 */
import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "os";
import { createMachinesRouter } from "./machines";
import { setCloudCapacityReader } from "../providers/claude-cloud/capacity";
import { CLOUD_NODE_BASE_URL } from "../providers/claude-cloud/node";
import type { AppContext } from "../types";

afterEach(() => setCloudCapacityReader(null));

async function list(): Promise<{ machines: Array<{ id: string; cloud?: Record<string, unknown> | null }> }> {
  const ctx = {
    json: (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } }),
    machineStore: {
      list: () => [
        { id: "m-local", baseUrl: null, slots: null, lastHeartbeatAt: "2026-12-01T10:00:00.000Z" },
        { id: "m-cloud", baseUrl: CLOUD_NODE_BASE_URL, slots: 6, lastHeartbeatAt: "2026-12-01T10:00:00.000Z" },
      ],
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
  return (await createMachinesRouter(ctx)(req, new URL(req.url), "/api/machines", "GET"))!.json();
}

describe("GET /api/machines, cloud row", () => {
  test("carries sessions, GB and free seats on the cloud row only", async () => {
    setCloudCapacityReader(() => ({ liveSessions: 2, offReason: null }));
    const body = await list();
    expect(body.machines[0]!.cloud).toBeUndefined();
    expect(body.machines[1]!.cloud).toMatchObject({ liveSessions: 2, gbInUse: 32, slots: 6, freeSlots: 4, gbTotal: 96, offReason: null });
  });

  test("an off node says why", async () => {
    setCloudCapacityReader(() => ({ liveSessions: 0, offReason: "switched off by setting" }));
    expect((await list()).machines[1]!.cloud).toMatchObject({ offReason: "switched off by setting" });
  });
});
