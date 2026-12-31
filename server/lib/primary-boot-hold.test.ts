/**
 * @covers MACHINE-07
 *
 * The boot wait of a primary back from being away (track T9): it writes only
 * once EVERY paired node confirmed, through the epoch headers of its answers,
 * that it still recognizes this server as the primary at this epoch. The
 * primary calls its nodes through the REAL node client; each fake node answers
 * with its REAL `rejectStale` and, past it, with the headers the front door
 * stamps (`nodeStateHeaders`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, initDatabase } from "../../scripts/lib/db/db";
import type { PrimaryHoldStatus } from "../../shared/primary-hold";
import { bootHoldRefusal, gatedRefusal, setPrimaryFence } from "./primary-fence";
import { createPrimaryRole, fenceInternalWrites, initPrimaryRole, isThisServerPrimary, onStaleAnswer, type PrimaryRole } from "../../scripts/lib/db/primary-role";
import { readRetired } from "./primary-switch";
import { nodeForUrl, wireReplacedPrimary } from "./primary-replaced";
import {
  bootHoldDecision, pairedNodesForHold, bootHoldStatus, NODE_EPOCH_HEADER, NODE_PRIMARY_HEADER, nodeConfirms, nodeStateHeaders, readNodeState,
  releaseBootHoldByHand, resetBootHold, stampNodeState, startBootHold,
} from "./primary-boot-hold";
import { createNodeClient } from "../services/node-client";
import { handlePrimaryHold } from "../routes/primary-hold";

const migration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
const PC = { id: "m-pc", name: "pc", baseUrl: "https://pc.example.test:3333" };
const LINUX = { id: "m-linux", name: "linux", baseUrl: "https://linux.example.test:3333" };

let root: string;
let previousDataDir: string | undefined;
let appDataDir: string;
let role: PrimaryRole;
let restarts: number;
let changes: PrimaryHoldStatus[];
const extraDatabases: Database[] = [];

type NodeBehavior =
  | { kind: "aware"; epoch: number; primary: string; status?: number }
  | { kind: "old-build"; status?: number }
  | { kind: "down" };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "primary-boot-hold-"));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = join(root, "data");
  const db = initDatabase(join(import.meta.dir, "..", ".."), root);
  appDataDir = join(root, "app-data");
  mkdirSync(appDataDir, { recursive: true });
  // The Mac: the primary at epoch 11, back from a trip.
  role = initPrimaryRole({ db, stateFile: join(appDataDir, "primary-state.json"), localMachineId: () => "m-mac", log: () => {} });
  role.adopt({ primaryMachineId: "m-mac", epoch: 11 });
  restarts = 0;
  changes = [];
  wireReplacedPrimary({
    appDataDir, role, machineFor: (url) => nodeForUrl([PC, LINUX], url), restart: () => { restarts++; }, log: () => {},
  });
});

afterEach(() => {
  onStaleAnswer(null);
  resetBootHold();
  const blank = new Database(":memory:");
  extraDatabases.push(blank);
  blank.exec(migration);
  initPrimaryRole({ db: blank, stateFile: join(root, "none.json"), localMachineId: () => "m-none", log: () => {} });
  setPrimaryFence(null);
  fenceInternalWrites(false);
  closeDatabase();
  for (const d of extraDatabases.splice(0)) d.close();
  if (previousDataDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previousDataDir;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* temp dir cleanup only */ }
});

function hold(nodes = [PC, LINUX]): void {
  startBootHold({
    role,
    pairedNodes: () => nodes.map(({ id, name }) => ({ id, name })),
    nodeFor: (url) => nodeForUrl(nodes, url),
    onChange: (status) => { changes.push(status); },
    log: () => {},
  });
}

/** A node's own role, as the server behind that URL holds it. */
function nodeRole(epoch: number, primary: string): PrimaryRole {
  const db = new Database(":memory:");
  extraDatabases.push(db);
  db.exec(migration);
  const r = createPrimaryRole({ db, stateFile: join(root, `node-${crypto.randomUUID()}.json`), localMachineId: () => "m-node", log: () => {} });
  r.adopt({ primaryMachineId: primary, epoch });
  return r;
}

/** The Mac's client to the fleet: every URL answers as its node is set up. */
function fleet(behavior: Record<string, NodeBehavior>) {
  const roles = new Map<string, PrimaryRole>();
  return createNodeClient({
    fetch: async (input, init) => {
      const url = String(input);
      const node = [PC, LINUX].find((n) => url.startsWith(n.baseUrl))!;
      const b = behavior[node.id]!;
      if (b.kind === "down") throw new TypeError("fetch failed");
      if (b.kind === "old-build") return new Response("{}", { status: b.status ?? 404 });
      const r = roles.get(node.id) ?? roles.set(node.id, nodeRole(b.epoch, b.primary)).get(node.id)!;
      const stale = r.rejectStale(new Request(url, init as RequestInit));
      if (stale) return stale;
      const status = b.status ?? 404;
      const body = status === 403 ? { code: "node_run_scope", error: "not your channel" } : { error: "not found" };
      return stampNodeState(new Response(JSON.stringify(body), { status }), nodeStateHeaders(r));
    },
    now: () => Date.now(),
    wait: async () => {},
    version: "test",
    hostname: "mac",
  });
}

async function probe(client: ReturnType<typeof fleet>, nodes = [PC, LINUX]): Promise<void> {
  await Promise.all(nodes.map((n) => client.readRun({ baseUrl: n.baseUrl, token: "t", runId: "heartbeat-probe" }).catch(() => null)));
}

describe("the decision, pure", () => {
  const pc = { id: "m-pc", name: "pc" };
  const linux = { id: "m-linux", name: "linux" };
  test("both nodes confirmed: release", () => {
    expect(bootHoldDecision([pc, linux], new Set(["m-pc", "m-linux"]))).toEqual({ release: true, confirmed: [pc, linux], missing: [] });
  });
  test("one of the two: no release, the other is missing", () => {
    expect(bootHoldDecision([pc, linux], new Set(["m-pc"]))).toEqual({ release: false, confirmed: [pc], missing: [linux] });
  });
  test("a confirmation from a machine that is not expected counts for nothing", () => {
    expect(bootHoldDecision([pc, linux], new Set(["m-pc", "m-ghost"])).release).toBe(false);
  });
  test("only our exact epoch and our machine confirm", () => {
    const ours = { epoch: 11, machineId: "m-mac" };
    expect(nodeConfirms({ epoch: 11, primary: "m-mac" }, ours)).toBe(true);
    expect(nodeConfirms({ epoch: 10, primary: "m-mac" }, ours)).toBe(false);
    expect(nodeConfirms({ epoch: 12, primary: "m-mac" }, ours)).toBe(false);
    expect(nodeConfirms({ epoch: 11, primary: "m-linux" }, ours)).toBe(false);
    expect(nodeConfirms({ epoch: null, primary: null }, ours)).toBe(false);
  });
  test("the headers read back what the node stamped; garbage reads as absent", () => {
    const res = stampNodeState(new Response("{}", { status: 403 }), nodeStateHeaders(nodeRole(11, "m-mac")));
    expect(res.headers.get(NODE_EPOCH_HEADER)).toBe("11");
    expect(res.headers.get(NODE_PRIMARY_HEADER)).toBe("m-mac");
    expect(readNodeState(res.headers)).toEqual({ epoch: 11, primary: "m-mac" });
    expect(readNodeState(new Headers({ [NODE_EPOCH_HEADER]: "11abc" }))).toEqual({ epoch: null, primary: null });
  });
});

describe("a primary back from being away, two paired nodes", () => {
  test("the PC never heard of epoch 12 and answers; Linux claimed at 12: no release from the PC, retirement from Linux", async () => {
    hold();
    // The PC: an old build (404, no header), then one that knows only the Mac's older epoch.
    await probe(fleet({ "m-pc": { kind: "old-build" }, "m-linux": { kind: "down" } }));
    await probe(fleet({ "m-pc": { kind: "aware", epoch: 10, primary: "m-mac" }, "m-linux": { kind: "down" } }));
    expect(bootHoldStatus()).toMatchObject({ active: true, confirmed: [], missing: [{ name: "pc" }, { name: "linux" }] });
    expect(isThisServerPrimary()).toBe(false);
    expect(readRetired(appDataDir)).toBeNull();

    // Linux comes back up: it holds the primary at 12 and refuses the Mac's epoch 11.
    await probe(fleet({ "m-pc": { kind: "old-build" }, "m-linux": { kind: "aware", epoch: 12, primary: "m-linux" } }));
    expect(readRetired(appDataDir)).toMatchObject({ epoch: 12, toMachineId: "m-linux", phase: "pending-set-aside" });
    expect(restarts).toBe(1);
    expect(isThisServerPrimary()).toBe(false);
  });

  test("both confirm, a 404 and a 403 of another channel alike: released, and confirmations add up across rounds", async () => {
    hold();
    await probe(fleet({ "m-pc": { kind: "aware", epoch: 11, primary: "m-mac", status: 403 }, "m-linux": { kind: "down" } }));
    expect(bootHoldStatus()).toMatchObject({ active: true, confirmed: [{ name: "pc" }], missing: [{ name: "linux" }] });
    expect(isThisServerPrimary()).toBe(false);

    // Next round: the PC is down now, Linux answers. The PC's confirmation from before still counts.
    await probe(fleet({ "m-pc": { kind: "down" }, "m-linux": { kind: "aware", epoch: 11, primary: "m-mac" } }));
    expect(bootHoldStatus()).toEqual({ active: false, epoch: 11, confirmed: [{ id: "m-pc", name: "pc" }, { id: "m-linux", name: "linux" }], missing: [] });
    expect(isThisServerPrimary()).toBe(true);
    expect(changes.map((c) => c.active)).toEqual([true, false]);
  });

  test("only one of the two confirms, round after round: no release", async () => {
    hold();
    const client = fleet({ "m-pc": { kind: "aware", epoch: 11, primary: "m-mac" }, "m-linux": { kind: "down" } });
    for (let i = 0; i < 3; i++) await probe(client);
    expect(bootHoldStatus().active).toBe(true);
    expect(isThisServerPrimary()).toBe(false);
  });

  test("a node at our epoch that names another primary does not confirm", async () => {
    hold([PC]);
    await probe(fleet({ "m-pc": { kind: "aware", epoch: 11, primary: "m-linux" } }), [PC]);
    expect(bootHoldStatus().active).toBe(true);
  });
});

describe("the wait is visible and has a way out", () => {
  test("writes get 503 with the missing nodes; the pairing and the release pass; the access gate comes first", () => {
    hold();
    const refused = bootHoldRefusal("/api/tasks", "POST");
    expect(refused?.status).toBe(503);
    // Through the front door's own entry check: the wait is part of it.
    expect(gatedRefusal(() => null, "/api/tasks", "POST")?.status).toBe(503);
    expect(gatedRefusal(() => new Response(null, { status: 401 }), "/api/tasks", "POST")?.status).toBe(401);
    expect(bootHoldRefusal("/api/machines/pair", "POST")).toBeNull();
    expect(bootHoldRefusal("/api/machines/primary-hold/release", "POST")).toBeNull();
    expect(bootHoldRefusal("/api/machines/m-pc", "DELETE")?.status).toBe(503);
    expect(bootHoldRefusal("/api/auth/pair/request", "POST")).toBeNull();
  });

  test("the 503 body names the missing nodes", async () => {
    hold();
    const body = await bootHoldRefusal("/api/tasks", "POST")!.json() as { code: string; error: string; hold: PrimaryHoldStatus };
    expect(body.code).toBe("primary_waiting_for_nodes");
    expect(body.error).toContain("missing: pc, linux");
    expect(body.hold.missing.map((n) => n.name)).toEqual(["pc", "linux"]);
  });

  test("the interface reads the wait and ends it from this computer only", async () => {
    hold();
    const local = { requestIp: () => "127.0.0.1", requestIdentity: () => ({ role: "owner" as const, deviceId: null as string | null }) };
    const phone = { requestIp: () => "192.168.1.20", requestIdentity: () => ({ role: "owner" as const, deviceId: "d-phone" }) };
    const get = handlePrimaryHold(new Request("http://x/api/machines/primary-hold"), "/api/machines/primary-hold", "GET", local)!;
    expect(await get.json()).toMatchObject({ active: true, epoch: 11, missing: [{ name: "pc" }, { name: "linux" }] });

    const release = (ctx: typeof local) =>
      handlePrimaryHold(new Request("http://x/api/machines/primary-hold/release", { method: "POST" }), "/api/machines/primary-hold/release", "POST", ctx)!;
    expect(release(phone).status).toBe(403);
    expect(bootHoldStatus().active).toBe(true);
    const done = release(local);
    expect(done.status).toBe(200);
    expect(isThisServerPrimary()).toBe(true);
    expect(changes.map((c) => c.active)).toEqual([true, false]);
    expect(release(local).status).toBe(409);
    expect(releaseBootHoldByHand()).toBe(false);
  });
});

describe("pairedNodesForHold", () => {
  test("leaves out the local row, rows with no address, no token or a cloud address", () => {
    const list = [
      { id: "local", baseUrl: "http://127.0.0.1:3302" },
      { id: "a", baseUrl: "http://a.test" },
      { id: "b", baseUrl: null },
      { id: "c", baseUrl: "http://c.test" },
      { id: "cloud", baseUrl: "http://cloud.test" },
    ];
    const out = pairedNodesForHold(list, "local", (id) => (id === "c" ? null : "tok"), (u) => u.includes("cloud"));
    expect(out.map((n) => n.id)).toEqual(["a"]);
  });
});
