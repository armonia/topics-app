/**
 * `touchNode` is the heartbeat of a paired node and nothing else: a probe that answers a few
 * seconds after it read the list must not put back the name or the address the row had then.
 *
 * @covers KANBAN-76
 * @covers MACHINE-35
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createMachineStore } from "./machine-store";

function store() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  return { db, machines: createMachineStore(db, process.cwd()) };
}

describe("touchNode", () => {
  it("rimette online e data il battito, e non tocca né il nome né l'indirizzo cambiati nel frattempo", () => {
    const { db, machines } = store();
    const node = machines.upsertNode({ hostname: "pc:3393", name: "PC Windows", baseUrl: "http://127.0.0.1:3393" });
    db.run("UPDATE machines SET status = 'offline', last_heartbeat_at = '2026-10-26T15:53:00.000Z' WHERE id = ?", [node.id]);
    machines.rename(node.id, "PC di Attilio");
    db.run("UPDATE machines SET base_url = 'http://127.0.0.1:4444' WHERE id = ?", [node.id]);

    const touched = machines.touchNode(node.id)!;

    expect(touched.status).toBe("online");
    expect(touched.lastHeartbeatAt > "2026-10-26T15:53:00.000Z").toBe(true);
    expect(touched.name).toBe("PC di Attilio");
    expect(touched.baseUrl).toBe("http://127.0.0.1:4444");
  });

  it("una riga sparita nel frattempo non resuscita: null", () => {
    const { machines } = store();
    expect(machines.touchNode("non-esiste")).toBeNull();
  });
});

describe("markNodeOffline", () => {
  it("spegne subito un nodo in linea, qualunque sia il suo ultimo battito; una seconda volta non cambia niente", () => {
    const { machines } = store();
    const cloud = machines.upsertNode({ hostname: "claude-cloud", name: "Cloud Claude", baseUrl: "claude-cloud://" });
    expect(cloud.status).toBe("online");
    expect(machines.markNodeOffline(cloud.id)!.status).toBe("offline");
    expect(machines.get(cloud.id)!.status).toBe("offline");
    expect(machines.markNodeOffline(cloud.id)).toBeNull();
    expect(machines.markNodeOffline("non-esiste")).toBeNull();
  });
});

describe("the reported free RAM", () => {
  it("is kept, cleared by a null report, and dropped when too old", () => {
    const { machines } = store();
    const node = machines.upsertNode({ hostname: "pc:3394", name: "PC", baseUrl: "http://127.0.0.1:3394" });
    expect(machines.recordReported(node.id, { freeMemoryMb: 9000 })!.freeMemoryMb).toBe(9000);
    expect(machines.recordReported(node.id, { freeMemoryMb: null })!.freeMemoryMb).toBeUndefined();
    machines.recordReported(node.id, { freeMemoryMb: 9000 });
    expect(machines.recordReported(node.id, { freeDiskGb: 7.5 })!.freeDiskGb).toBe(7.5);
    expect(machines.recordReported(node.id, { freeDiskGb: null })!.freeDiskGb).toBeUndefined();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 10 * 60_000;
      expect(machines.recordReported(node.id, {})!.freeMemoryMb).toBeUndefined();
    } finally { Date.now = realNow; }
  });
});

describe("the CPU gate after a server restart (MACHINE-35)", () => {
  it("empty state and a first reading at 55%: the gate starts CLOSED, and opens only under 50%", () => {
    const { machines } = store();
    const node = machines.upsertNode({ hostname: "pc:3393", name: "PC Windows", baseUrl: "http://127.0.0.1:3393" });
    expect(machines.recordReported(node.id, { cpuBusyPercent: 55, freeMemoryMb: 16_000, resourceReport: true })!.cpuClosed).toBe(true);
    expect(machines.recordReported(node.id, { cpuBusyPercent: 52 })!.cpuClosed).toBe(true);
    expect(machines.recordReported(node.id, { cpuBusyPercent: 49 })!.cpuClosed).toBe(false);
    expect(machines.recordReported(node.id, { cpuBusyPercent: 55 })!.cpuClosed).toBe(false);
  });
});
