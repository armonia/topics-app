/**
 * TWO REAL SERVERS: A PAIRING SERVER COLLECTS A NODE CREDENTIAL, NOT AN OWNER'S.
 *
 * One of the `primary-role-two-servers-*` files: the scenarios that used to
 * share one 130 s file, split so each boots its own servers and the unit runner
 * can run them in parallel. The shared bench is `primary-role-two-servers-support.ts`.
 * Both servers boot through the real entry point (`bun run server.ts`) as child
 * processes, each with its own data folder and ports; the primary is chosen
 * the way production keeps it, `<APP_DATA_DIR>/primary-state.json`.
 *
 * @covers MACHINE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";
import { restrictMachineLikeDevices } from "../../scripts/lib/db/node-scope";
import {
  EPOCH_HEADER,
  MACHINE_HEADER,
  running,
  makeServer,
  logOf,
  primaryRow,
  channelOf,
  api,
  autoDispatchBoard,
  createCard,
  readCard,
  nodeCookie,
  withDb,
  status,
  bootPairedFleet,
  pairServerD,
  cleanupServers,
} from "./primary-role-two-servers-support";

const serverA = makeServer("a");
const serverB = makeServer("b");
let machineA = "";
/** B's row on A, written by the pairing. */
let nodeBOnA = "";

afterAll(cleanupServers);

describe("D, a third server that is not the fleet's primary, cannot steal B's channel from A (MACHINE-01)", () => {
  const serverD = makeServer("d");
  let machineD = "";
  /** B's row on D, written by D's pairing. */
  let nodeBOnD = "";

  beforeAll(async () => {
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 2));
  }, 300_000);

  test("D pairs B after A: the channel on B stays A's device, not D's", async () => {
    ({ machineD, nodeBOnD } = await pairServerD(serverD, serverB, machineA));
  }, 60_000);

  /**
   * The credential a server collects by pairing a node is a NODE credential,
   * not an owner's (card a97724c1). With an owner's, D could ask B to run a
   * command through the tunnel, and that command, running on B, is on
   * loopback: the one transport `pair/approve` trusts to hand the channel over.
   */
  test("(a) D's node cookie, through B's tunnel, gets 403 on commands, topics, pairing approval, settings and devices; the channel stays A's", async () => {
    const before = channelOf(serverB);
    const cookie = nodeCookie(serverD, nodeBOnD);
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const asD = (method: string, path: string, body?: unknown) =>
      status(`${tunnel}${path}`, undefined, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // The ghost's request, declaring a machine id and an epoch far above B's.
    const ghost = await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST", headers: { [MACHINE_HEADER]: crypto.randomUUID(), [EPOCH_HEADER]: "50" } });
    const { requestId } = await ghost.json() as { requestId: string };

    const refused: Array<[string, string, unknown?]> = [
      ["POST", "/api/sessions/any-session/commands/run", { command: `curl -X POST http://127.0.0.1:${serverB.port}/api/auth/pair/approve` }],
      ["POST", "/api/topics", { name: "from a node credential" }],
      ["POST", "/api/auth/pair/approve", { requestId }],
      ["GET", "/api/auth/pair/pending"],
      ["PATCH", "/api/settings", { theme: "dark" }],
      ["GET", "/api/auth/devices"],
      ["POST", "/api/terminal/sessions", { cwd: "/" }],
    ];
    for (const [method, path, body] of refused) {
      expect(await asD(method, path, body), `${method} ${path} with D's node cookie`).toEqual({ status: 403, code: "node_scope" });
    }
    const session = await (await fetch(`${tunnel}/api/auth/session`, { headers: { cookie } })).json() as { paired: boolean; role: string };
    expect(session, "B tells D what it is").toMatchObject({ paired: true, role: "node" });
    expect(channelOf(serverB), "nothing D tried moved B's channel").toEqual(before);
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 2 });
    await api(serverB, "POST", "/api/auth/pair/deny", { requestId });
  }, 60_000);

  test("(b) A's node cookie still reaches every route a primary calls on its node, and A runs a card on B", async () => {
    const cookie = nodeCookie(serverA, nodeBOnA);
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const asA = (method: string, path: string, body?: unknown) =>
      status(`${tunnel}${path}`, "2", {
        method,
        headers: { cookie, "user-agent": "Topics/test (a)", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const session = await (await fetch(`${tunnel}/api/auth/session`, { headers: { cookie } })).json() as { role: string };
    expect(session.role, "the primary's credential is a node credential too").toBe("node");

    for (const path of ["/api/providers/snapshot", "/api/system/machine-metrics", "/api/system/machine-security", "/api/system/machine-readout"]) {
      expect((await asA("GET", path)).status, `GET ${path}`).toBe(200);
    }
    // The heartbeat probe: a run that does not exist, answered by the route and not by the gate.
    expect((await asA("GET", "/api/nodes/runs/__probe__")).code).not.toBe("node_scope");

    // A card the primary sends: a repository on B whose origin matches the card's.
    const origin = "https://example.test/fleet/node-scope.git";
    const repo = join(serverB.root, "projects", "node-scope");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q"], ["remote", "add", "origin", origin]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: repo, env: gitEnv() }).exitCode).toBe(0);
    }
    await api(serverB, "POST", "/api/projects", { name: "node-scope", path: realpathSync(repo) });
    const created = await fetch(`${tunnel}/api/nodes/runs`, {
      method: "POST",
      headers: { cookie, "user-agent": "Topics/test (a)", "content-type": "application/json", [EPOCH_HEADER]: "2" },
      body: JSON.stringify({ originTaskId: crypto.randomUUID(), text: "A card the primary runs on its node", originUrl: origin }),
    });
    const run = await created.json() as { runId?: string };
    expect(typeof run.runId, `POST /api/nodes/runs answered ${created.status}: ${JSON.stringify(run)}`).toBe("string");
    expect((await asA("GET", `/api/nodes/runs/${run.runId}`)).status, "A reads its run").toBe(200);
    expect((await asA("DELETE", `/api/nodes/runs/${run.runId}`)).code, "A cancels its run").not.toBe("node_scope");
    // And the primary's credential is confined like D's: no command on its node.
    expect(await asA("POST", "/api/sessions/any-session/commands/run", { command: "true" })).toEqual({ status: 403, code: "node_scope" });
  }, 60_000);

  /**
   * A node credential reaches the run routes, but a run is a card that starts
   * in `bypassPermissions`: from D it would be execution again. Only the
   * channel's device creates runs, and reads, bundles and cancels only its own.
   */
  test("(a2) D's node cookie, through B's tunnel, gets 403 on POST/GET/bundle/DELETE runs and on a normal card; A still creates and cancels its own", async () => {
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const as = (cookie: string, ua: string) => (method: string, path: string, body?: unknown) =>
      status(`${tunnel}${path}`, "2", {
        method,
        headers: { cookie, "user-agent": ua, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const asA = as(nodeCookie(serverA, nodeBOnA), "Topics/test (a)");
    const asD = as(nodeCookie(serverD, nodeBOnD), "Topics/test (d)");
    const origin = "https://example.test/fleet/node-scope.git";

    const created = await fetch(`${tunnel}/api/nodes/runs`, {
      method: "POST",
      headers: { cookie: nodeCookie(serverA, nodeBOnA), "user-agent": "Topics/test (a)", "content-type": "application/json", [EPOCH_HEADER]: "2" },
      body: JSON.stringify({ originTaskId: crypto.randomUUID(), text: "A's run D must not touch", originUrl: origin }),
    });
    const run = await created.json() as { runId?: string };
    expect(created.status, JSON.stringify(run)).toBe(201);
    const board = await autoDispatchBoard(serverB, "d-target-board");
    const card = await createCard(serverB, board, { text: "a card of B's own board", status: "backlog" });

    const refused: Array<[string, string, unknown?]> = [
      ["POST", "/api/nodes/runs", { originTaskId: crypto.randomUUID(), text: "D's arbitrary text", originUrl: origin }],
      ["GET", `/api/nodes/runs/${run.runId}`],
      ["GET", `/api/nodes/runs/${run.runId}/bundle`],
      ["DELETE", `/api/nodes/runs/${run.runId}`],
      ["GET", `/api/nodes/runs/${card.id}`],
      ["DELETE", `/api/nodes/runs/${card.id}`],
    ];
    for (const [method, path, body] of refused) {
      expect(await asD(method, path, body), `${method} ${path} with D's node cookie`).toEqual({ status: 403, code: "node_run_scope" });
    }
    expect((await readCard(serverB, card)).status, "B's card is untouched").toBe("backlog");
    // A, the channel, is not refused on its own run, and still cannot reach B's normal card.
    expect((await asA("GET", `/api/nodes/runs/${run.runId}`)).status).toBe(200);
    expect(await asA("DELETE", `/api/nodes/runs/${card.id}`)).toEqual({ status: 403, code: "node_run_scope" });
    expect((await asA("DELETE", `/api/nodes/runs/${run.runId}`)).status).toBe(200);
  }, 60_000);

  test("(c) a phone paired on B stays owner: it creates a topic, reaches commands/run and the device list, and sees the servers as nodes", async () => {
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const phone = { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)" };
    const asked = await (await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST", headers: phone })).json() as { requestId: string; claim: string };
    const approved = await api<{ role: string }>(serverB, "POST", "/api/auth/pair/approve", { requestId: asked.requestId });
    expect(approved.role).toBe("owner");
    const collected = await fetch(`${tunnel}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`, { headers: phone });
    const cookie = (collected.headers.get("set-cookie") ?? "").split(";")[0]!;
    const asPhone = (method: string, path: string, body?: unknown) => fetch(`${tunnel}${path}`, {
      method,
      headers: { cookie, ...phone, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    expect((await (await asPhone("GET", "/api/auth/session")).json() as { role: string }).role).toBe("owner");
    const topic = await asPhone("POST", "/api/topics", { name: "from the phone" });
    expect(topic.status, await topic.clone().text()).toBeLessThan(300);
    // Past the gate: the route itself answers, and an empty command is its 400.
    expect((await asPhone("POST", "/api/sessions/any-session/commands/run", {})).status).toBe(400);
    const devices = await asPhone("GET", "/api/auth/devices");
    expect(devices.status).toBe(200);
    const roles = ((await devices.json()) as { devices: { role: string }[] }).devices.map((d) => d.role);
    expect(roles.filter((r) => r === "node").length, "A's and D's credentials are listed as nodes").toBeGreaterThanOrEqual(2);
    // And a machine takeover is still a local decision, as before.
    const ghost = await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST", headers: { [MACHINE_HEADER]: crypto.randomUUID(), [EPOCH_HEADER]: "50" } });
    const { requestId } = await ghost.json() as { requestId: string };
    const approve = await asPhone("POST", "/api/auth/pair/approve", { requestId });
    expect({ status: approve.status, body: await approve.json() }).toEqual({ status: 403, body: { error: "machine_pairing_requires_local_session" } });
    await api(serverB, "POST", "/api/auth/pair/deny", { requestId });
  }, 60_000);

  test("the migration turns a machine credential paired before the channel existed into a node one, with no user agent, and A's card still runs on B", async () => {
    const cookie = nodeCookie(serverA, nodeBOnA);
    const before = channelOf(serverB)!;
    const deviceId = before.channel_device_id!;
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const roleOf = async () => ((await (await fetch(`${tunnel}/api/auth/session`, { headers: { cookie } })).json()) as { role: string }).role;
    // What a node paired before 18/11 looks like: no channel, A's device with no mark and no
    // trace of a person on it. Whatever name it carries is not read.
    withDb(serverB, (db) => {
      db.run("DELETE FROM node_devices WHERE device_id = ?", [deviceId]);
      db.run("UPDATE primary_state SET channel_device_id = NULL, channel_machine_id = NULL WHERE id = 1");
    });
    expect(await roleOf(), "unmarked, it was an owner").toBe("owner");
    withDb(serverB, (db) => restrictMachineLikeDevices(db));
    // The bare cookie, no Topics user agent: the role comes from the database.
    expect(await roleOf()).toBe("node");
    expect((await status(`${tunnel}/api/topics`, undefined, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) })).status).toBe(403);
    // And the fleet keeps working on the migrated machine: A's card is created on B.
    const created = await fetch(`${tunnel}/api/nodes/runs`, {
      method: "POST",
      headers: { cookie, "user-agent": "Topics/test (a)", "content-type": "application/json", [EPOCH_HEADER]: "2" },
      body: JSON.stringify({ originTaskId: crypto.randomUUID(), text: "A card after the migration", originUrl: "https://example.test/fleet/node-scope.git" }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    withDb(serverB, (db) => db.run("UPDATE primary_state SET channel_device_id = ?, channel_machine_id = ? WHERE id = 1", [before.channel_device_id, before.channel_machine_id]));
  }, 60_000);

  test("an owner credential a Topics server calls the run routes with is narrowed to a node one, never the other way", async () => {
    const cookie = nodeCookie(serverA, nodeBOnA);
    const deviceId = channelOf(serverB)!.channel_device_id!;
    withDb(serverB, (db) => db.run("DELETE FROM node_devices WHERE device_id = ?", [deviceId]));
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const roleOf = async () => ((await (await fetch(`${tunnel}/api/auth/session`, { headers: { cookie } })).json()) as { role: string }).role;
    expect(await roleOf()).toBe("owner");
    // A's next heartbeat probe, as its node client sends it.
    await fetch(`${tunnel}/api/nodes/runs/__probe__`, { headers: { cookie, "user-agent": "Topics/test (a)" } });
    expect(await roleOf()).toBe("node");
    expect(logOf(serverB)).toContain(`device ${deviceId} called the node routes as a Topics server`);
  }, 60_000);

});

