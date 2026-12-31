/**
 * Declared slots: the column, the store, the PATCH route and the overflow
 * that reads them (card cbf3b91d).
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createMachineStore } from "./machine-store";
import { createMachinesRouter } from "../routes/machines";
import { effectiveSlots, overflowMachinesFrom, pickOverflowMachine, type OverflowMachine } from "./dispatch-overflow";
import type { AppContext } from "../types";

function store() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  return createMachineStore(db, process.cwd());
}

describe("machine slots", () => {
  it("a node starts without a declaration and keeps the one set", () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "pc:1", name: "PC", baseUrl: "http://pc.test" });
    expect(node.slots).toBeNull();
    expect(machines.setSlots(node.id, 4)!.slots).toBe(4);
    expect(machines.touchNode(node.id)!.slots).toBe(4);
    expect(machines.setSlots(node.id, null)!.slots).toBeNull();
    expect(machines.setSlots("gone", 3)).toBeNull();
  });

  it("the overflow list carries the declaration and a card fits up to it", () => {
    const rows = [{ id: "pc", name: "PC", baseUrl: "http://pc.test", status: "online", slots: 4 }];
    const [pc] = overflowMachinesFrom({ rows, isCloud: () => false, cloudEnabled: false, environmentOk: null, wakeable: false });
    expect(pc!.slots).toBe(4);
    const ok = { cloudCredit: false, githubOrigin: false, model: null };
    expect(pickOverflowMachine([pc!], { ...ok, load: () => 3 })?.id).toBe("pc");
    expect(pickOverflowMachine([pc!], { ...ok, load: () => 4 })).toBeNull();
  });

  it("reported free RAM caps the declaration: running + (free - 4 GB) / 150 MB, ceiling 50", () => {
    const node: OverflowMachine = { id: "pc", name: "PC", kind: "node", online: true, slots: 6 };
    expect(effectiveSlots(node)).toBe(6);
    expect(effectiveSlots({ ...node, freeMemoryMb: 12 * 1024 })).toBe(50);
    expect(effectiveSlots({ ...node, freeMemoryMb: 8 * 1024 })).toBe(27);
    expect(effectiveSlots({ ...node, freeMemoryMb: 3 * 1024 })).toBe(0);
    expect(effectiveSlots({ ...node, slots: 2, freeMemoryMb: 30 * 1024 })).toBe(50);
  });
});

describe("slots 0 drains a machine", () => {
  it("overflow wiring keeps 0 and the machine takes no card", () => {
    const rows = [{ id: "pc", name: "PC", baseUrl: "http://pc.test", status: "online", slots: 0 }];
    const [pc] = overflowMachinesFrom({ rows, isCloud: () => false, cloudEnabled: false, environmentOk: null, wakeable: false });
    expect(pc!.slots).toBe(0);
    expect(effectiveSlots(pc!)).toBe(0);
    expect(pickOverflowMachine([pc!], { cloudCredit: false, githubOrigin: false, model: null, load: () => 0 })).toBeNull();
    expect(pickOverflowMachine([{ ...pc!, slots: 2 }], { cloudCredit: false, githubOrigin: false, model: null, load: () => 0 })?.id).toBe("pc");
  });
});

describe("PATCH /api/machines/:id with slots", () => {
  function patch(machines: ReturnType<typeof store>, id: string, body: unknown): Promise<Response | null> {
    const ctx = {
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
      errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
      readJSON: async () => body,
      matchRoute: (path: string, pattern: string) => {
        const m = path.match(new RegExp(`^${pattern.replace(":id", "([^/]+)")}$`));
        return m ? { id: m[1] } : null;
      },
      machineStore: machines,
      broadcastToAll: () => {},
      requestIdentity: () => ({ kind: "owner" }),
    } as unknown as AppContext;
    const req = new Request(`http://localhost/api/machines/${id}`, { method: "PATCH" });
    const url = new URL(req.url);
    return Promise.resolve(createMachinesRouter(ctx)(req, url, url.pathname, "PATCH"));
  }

  it("accepts 0-8 and null, refuses the rest", async () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "pc:1", name: "PC", baseUrl: "http://pc.test" });
    const ok = await patch(machines, node.id, { slots: 4 });
    expect(ok!.status).toBe(200);
    expect(((await ok!.json()) as { slots: number }).slots).toBe(4);
    const zero = await patch(machines, node.id, { slots: 0 });
    expect(zero!.status).toBe(200);
    expect(machines.get(node.id)!.slots).toBe(0);
    const back = await patch(machines, node.id, { slots: null });
    expect(back!.status).toBe(200);
    expect(machines.get(node.id)!.slots).toBeNull();
    await patch(machines, node.id, { slots: 4 });
    for (const bad of [9, -1, 2.5, "4"]) expect((await patch(machines, node.id, { slots: bad }))!.status).toBe(400);
    expect((await patch(machines, "gone", { slots: 2 }))!.status).toBe(404);
    expect(machines.get(node.id)!.slots).toBe(4);
  });

  it("the cloud row takes a limit up to the measurement ceiling", async () => {
    const machines = store();
    const cloud = machines.upsertNode({ hostname: "claude-cloud", name: "Cloud", baseUrl: "claude-cloud://" });
    expect((await patch(machines, cloud.id, { slots: 24 }))!.status).toBe(200);
    expect((await patch(machines, cloud.id, { slots: 32 }))!.status).toBe(200);
    expect((await patch(machines, cloud.id, { slots: 33 }))!.status).toBe(400);
    expect(machines.get(cloud.id)!.slots).toBe(32);
  });
});
