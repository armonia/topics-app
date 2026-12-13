/**
 * TWO REAL SERVERS, ONE PRIMARY: DEFAULTS, PAIRING AND THE EPOCH NOBODY ELSE MOVES.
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
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  STALE_CODE,
  makeServer,
  base,
  boot,
  stop,
  writePrimaryState,
  primaryRow,
  channelOf,
  api,
  autoDispatchBoard,
  createCard,
  waitClaimed,
  withDb,
  status,
  doors,
  pairAndAdopt,
  cleanupServers,
} from "./primary-role-two-servers-support";

const serverA = makeServer("a");
const serverB = makeServer("b");
let machineA = "";
/** B's row on A, written by the pairing. */
let nodeBOnA = "";

afterAll(cleanupServers);

describe("default unchanged: no primary chosen", () => {
  test("a virgin server claims a todo card and lets requests without an epoch through", async () => {
    await boot(serverA);
    const board = await autoDispatchBoard(serverA, "virgin-board");
    const card = await createCard(serverA, board, { text: "virgin todo card", status: "todo" });
    const after = await waitClaimed(serverA, card);
    expect(after.dispatchError ?? "", "the claim ran and reached the model choice").toMatch(/coding model/);

    for (const [door, call] of Object.entries(doors(serverA))) {
      expect((await call()).status, `${door} without an epoch header`).not.toBe(409);
    }

    const { machines } = await api<{ machines: { id: string; baseUrl: string | null }[] }>(serverA, "GET", "/api/machines");
    const local = machines.filter((m) => m.baseUrl === null);
    expect(local.length, "a virgin server knows only its own machine").toBe(1);
    machineA = local[0]!.id;
    await stop(serverA);
  }, 180_000);
});

describe("A is the primary at epoch 2, B is not", () => {
  beforeAll(async () => {
    if (!machineA) throw new Error("the first boot of A did not record its machine id");
    writePrimaryState(serverA, machineA, 2);
    // B is a virgin node: no primary chosen, epoch 0, until the pairing teaches it.
    await Promise.all([boot(serverA), boot(serverB)]);
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: null, epoch: 0 });
  }, 200_000);

  test("A refuses epoch 1 with stale_primary_epoch on nodes, model proxy and both tunnel ports; epoch 2 and no header pass", async () => {
    for (const [door, call] of Object.entries(doors(serverA))) {
      const stale = await call("1");
      expect(stale, `${door} with epoch 1`).toEqual({ status: 409, code: STALE_CODE });
      expect((await call("2")).status, `${door} with epoch 2`).not.toBe(409);
      expect((await call()).status, `${door} without an epoch header`).not.toBe(409);
    }
  }, 60_000);

  test("an unauthenticated caller declaring the next epoch changes nothing on A", async () => {
    const claim = {};
    // Epoch 3, one above A: only authentication stops it.
    // From outside (the tunnel ports carry no owner session) and on the model proxy without a token.
    const anonymous = [
      status(`http://127.0.0.1:${serverA.tunnelPort}/api/nodes/delegated-requests`, "3", { headers: claim }),
      status(`http://127.0.0.1:${serverA.tunnelHttpPort}/api/nodes/delegated-requests`, "3", { headers: claim }),
      status(`http://127.0.0.1:${serverA.modelProxyPort}/v1/messages`, "3", { method: "POST", headers: { ...claim, "content-type": "application/json" }, body: "{}" }),
    ];
    for (const res of await Promise.all(anonymous)) expect(res.status, "refused for lack of credentials").toBe(401);
    // A path the access gate lets through with no identity reaches the nodes router: still no adoption.
    const exempt = await status(`http://127.0.0.1:${serverA.tunnelPort}/api/nodes/delegated-requests`, "3", {
      method: "POST", headers: { ...claim, "content-type": "application/json" }, body: "{}",
    });
    expect(exempt.status).not.toBe(409);
    // Had epoch 3 been adopted, epoch 2 would now be stale.
    for (const [door, call] of Object.entries(doors(serverA))) {
      expect((await call("2")).status, `${door} with epoch 2 after the anonymous claim`).not.toBe(409);
    }
    const row = withDb(serverA, (db) => db.query("SELECT epoch FROM primary_state WHERE id = 1").get() as { epoch: number });
    expect(row.epoch).toBe(2);
  }, 60_000);

  test("A pairs virgin B as a node: B records A as its channel and adopts epoch 2 from A's heartbeat", async () => {
    nodeBOnA = await pairAndAdopt(serverA, serverB, machineA, 2);
  }, 120_000);

  test("loopback on A and on B, and a second owner device on B, declare higher epochs and move nothing", async () => {
    for (let i = 0; i < 20; i++) {
      expect((await status(`${base(serverA)}/api/nodes/delegated-requests`, String(3 + i))).status).not.toBe(409);
      expect((await status(`${base(serverB)}/api/nodes/delegated-requests`, String(3 + i))).status).not.toBe(409);
    }
    // A second device paired on B as owner (a phone, a browser): authenticated, and not the channel.
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const asked = await (await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST" })).json() as { requestId: string; claim: string };
    await api(serverB, "POST", "/api/auth/pair/approve", { requestId: asked.requestId });
    const collected = await fetch(`${tunnel}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
    const cookie = (collected.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie, "the second device received its session").toContain("=");
    for (const epoch of ["3", "99"]) {
      const res = await status(`${tunnel}/api/nodes/delegated-requests`, epoch, { headers: { cookie } });
      expect(res.status, "the device is authenticated").not.toBe(401);
    }
    expect(primaryRow(serverA)).toMatchObject({ primary_machine_id: machineA, epoch: 2 });
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 2 });
    expect(channelOf(serverB)?.channel_machine_id, "a pairing that declares no machine leaves the channel alone").toBe(machineA);
  }, 60_000);

  test("a paired node with a valid model token declaring a huge epoch on the proxy changes nothing on A", async () => {
    if (!nodeBOnA) throw new Error("the pairing test did not record B's machine id on A");
    const { token } = await api<{ token: string }>(serverA, "POST", `/api/machines/${nodeBOnA}/model-token`);
    // A huge epoch, and the next one: only "the proxy never adopts" stops either.
    for (const epoch of [String(Number.MAX_SAFE_INTEGER), "3"]) {
      const res = await status(`http://127.0.0.1:${serverA.modelProxyPort}/v1/messages/count_tokens`, epoch, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-test", messages: [] }),
      });
      expect(res.status, `epoch ${epoch}: the token is valid, the proxy let the caller in`).not.toBe(401);
    }
    expect(primaryRow(serverA)).toMatchObject({ primary_machine_id: machineA, epoch: 2 });
    expect(JSON.parse(readFileSync(join(serverA.root, "app-data", "primary-state.json"), "utf8"))).toMatchObject({ primaryMachineId: machineA, epoch: 2 });
    for (const [door, call] of Object.entries(doors(serverA))) {
      expect((await call("2")).status, `${door} with epoch 2 after the node's claim`).not.toBe(409);
    }
  }, 60_000);

});

