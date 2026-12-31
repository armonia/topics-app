/**
 * A node paired through a tunnel is stored under its URL host; once it reports its real name the row
 * takes it, so a primary switch (which looks the target up by hostname) finds it (card 5ca698b1).
 *
 * @covers KANBAN-76
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { createMachineStore } from "./machine-store";
import { createNodeProbe } from "./node-heartbeat";
import { NodeError } from "./node-client";

function store() {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  return createMachineStore(db, process.cwd());
}

describe("setNodeHostname", () => {
  it("renames the row, keeps id and address, and refuses a name another row holds", () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "127.0.0.1:3401", name: "Cloud node", baseUrl: "http://127.0.0.1:3401" });
    machines.upsertNode({ hostname: "taken-host", name: "Other", baseUrl: "http://127.0.0.1:3402" });

    expect(machines.setNodeHostname(node.id, "taken-host")).toBeNull();
    expect(machines.setNodeHostname(node.id, "")).toBeNull();
    const renamed = machines.setNodeHostname(node.id, "real-node")!;

    expect(renamed.id).toBe(node.id);
    expect(renamed.baseUrl).toBe("http://127.0.0.1:3401");
    expect(machines.getByHostname("real-node")?.id).toBe(node.id);
    expect(machines.getByHostname("127.0.0.1:3401")).toBeNull();
  });
});

describe("pairing the same node again after the rename", () => {
  it("finds the renamed row by its address: one row, same id", () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "127.0.0.1:3401", name: "Cloud node", baseUrl: "http://127.0.0.1:3401" });
    machines.setNodeHostname(node.id, "real-node");
    const again = machines.upsertNode({ hostname: "127.0.0.1:3401", name: "Cloud node", baseUrl: "http://127.0.0.1:3401" });
    expect(again.id).toBe(node.id);
    expect(again.hostname).toBe("real-node");
    expect(machines.list().filter((m) => m.baseUrl === "http://127.0.0.1:3401")).toHaveLength(1);
  });
});

describe("the probe and the node's own name", () => {
  function probeOf(machines: ReturnType<typeof store>, reported: string | null) {
    return createNodeProbe({
      list: () => machines.list(),
      client: {
        readRun: async () => { throw new NodeError("not_found", "nf", 404); },
        readVersion: async () => ({ version: "1.0.0", worktreeStandard: false, hostname: reported }),
      },
      tokenOf: () => "tok",
      touch: (id) => machines.touchNode(id),
      renameHost: (id, host) => machines.setNodeHostname(id, host),
      recordReported: (id, input) => machines.recordReported(id, input),
      onRefreshed: () => {},
      isCloud: () => false,
    });
  }
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

  it("renames a row still keyed by its tunnel address", async () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "127.0.0.1:3401", name: "Cloud node", baseUrl: "http://127.0.0.1:3401" });
    probeOf(machines, "real-node")();
    await settle();
    expect(machines.get(node.id)?.hostname).toBe("real-node");
  });

  it("leaves a row that already has a real name alone", async () => {
    const machines = store();
    const node = machines.upsertNode({ hostname: "chosen-name", name: "Node", baseUrl: "http://127.0.0.1:3401" });
    probeOf(machines, "real-node")();
    await settle();
    expect(machines.get(node.id)?.hostname).toBe("chosen-name");
  });
});

describe("pairing a machine the server already knew without an address", () => {
  function withBareRow(host: string) {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
    const machines = createMachineStore(db, process.cwd());
    const now = new Date().toISOString();
    db.run(
      `INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, last_heartbeat_at, last_seen_at, base_url, created_at, updated_at)
       VALUES ('old-id', ?, ?, '', '', '0.0.0', 'offline', ?, ?, NULL, ?, ?)`,
      [host, host, now, now, now, now],
    );
    return machines;
  }

  it("reuses the row with no address when the node reports its hostname", () => {
    const machines = withBareRow("old-primary");
    const out = machines.upsertNode({ hostname: "127.0.0.1:3302", name: "Old", baseUrl: "http://127.0.0.1:3302", reportedHostname: "old-primary" });
    expect(out.id).toBe("old-id");
    expect(out.baseUrl).toBe("http://127.0.0.1:3302");
    expect(machines.getByHostname("127.0.0.1:3302")).toBeNull();
  });

  it("inserts a new row when the reported name is this machine's own", () => {
    const machines = store();
    const local = machines.upsertLocal();
    const out = machines.upsertNode({ hostname: "127.0.0.1:3302", name: "N", baseUrl: "http://127.0.0.1:3302", reportedHostname: local.hostname });
    expect(out.id).not.toBe(local.id);
  });

  it("inserts a new row when the reported name belongs to an already paired row", () => {
    const machines = store();
    const paired = machines.upsertNode({ hostname: "paired-host", name: "P", baseUrl: "http://127.0.0.1:3401" });
    const out = machines.upsertNode({ hostname: "127.0.0.1:3302", name: "N", baseUrl: "http://127.0.0.1:3302", reportedHostname: "paired-host" });
    expect(out.id).not.toBe(paired.id);
    expect(machines.getByHostname("127.0.0.1:3302")?.id).toBe(out.id);
  });
});
