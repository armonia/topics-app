/**
 * TWO REAL SERVERS: A NODE FOLLOWS A NEW PRIMARY BY EPOCH ONLY.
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
import { slackMs } from "../helpers/time-slack";
import {
  EPOCH_HEADER,
  MACHINE_HEADER,
  makeServer,
  logOf,
  boot,
  stop,
  writePrimaryState,
  primaryRow,
  channelOf,
  api,
  pairAsMachine,
  status,
  bootPairedFleet,
  cleanupServers,
} from "./primary-role-two-servers-support";

const serverA = makeServer("a");
const serverB = makeServer("b");
let machineA = "";
/** B's row on A, written by the pairing. */
let nodeBOnA = "";

afterAll(cleanupServers);

describe("the channel follows a new primary, by epoch only", () => {
  const serverD = makeServer("d");
  /** A machine id nobody runs: what a pairing declares is a declaration, not a proof. */
  const ghost = crypto.randomUUID();

  beforeAll(async () => {
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 2));
  }, 300_000);

  test("A restarted at a higher epoch is still adopted by B", async () => {
    await stop(serverA);
    writePrimaryState(serverA, machineA, 8);
    await boot(serverA);
    const until = Date.now() + slackMs(45_000);
    while (Date.now() < until && primaryRow(serverB).epoch !== 8) await Bun.sleep(500);
    expect(primaryRow(serverB), `B adopted A's new epoch\n${logOf(serverB)}`).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
  }, 120_000);

  /**
   * The other half of the same defect, and the one a guard against "last
   * pairing wins" can easily create: if a channel were frozen at the first
   * pairing, a node could NEVER follow a legitimate change of primary. The
   * line is the epoch: a pairing the owner approves takes the channel over
   * only when it declares one above the epoch the node adopted, and only a
   * chosen primary declares an epoch at all.
   */
  test("a ghost pairing approved through the tunnel with an owner cookie is refused: the channel stays put (MACHINE-01)", async () => {
    const before = channelOf(serverB);
    expect(before?.channel_machine_id, "B's channel is A's before the ghost shows up").toBe(machineA);

    // An owner device paired through the tunnel: the cookie it collects is
    // exactly what a secondary server, already paired as owner, carries
    // back through the tunnel too — the door this guard closes.
    const tunnel = `http://127.0.0.1:${serverB.tunnelHttpPort}`;
    const asked = await (await fetch(`${tunnel}/api/auth/pair/request`, { method: "POST" })).json() as { requestId: string; claim: string };
    await api(serverB, "POST", "/api/auth/pair/approve", { requestId: asked.requestId });
    const collected = await fetch(`${tunnel}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
    const ownerCookie = (collected.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(ownerCookie, "the device received its owner session").toContain("=");

    // The ghost declares a machine id and an epoch far above B's current one.
    const ghostId = crypto.randomUUID();
    const reqRes = await fetch(`${tunnel}/api/auth/pair/request`, {
      method: "POST",
      headers: { [MACHINE_HEADER]: ghostId, [EPOCH_HEADER]: "50" },
    });
    expect(reqRes.ok).toBe(true);
    const { requestId } = await reqRes.json() as { requestId: string };

    // Approved through the tunnel, with a real owner cookie: refused at the door.
    const approveRes = await fetch(`${tunnel}/api/auth/pair/approve`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ requestId }),
    });
    expect({ status: approveRes.status, body: await approveRes.json() }, "a tunnel call, even with an owner cookie, is not a local session")
      .toEqual({ status: 403, body: { error: "machine_pairing_requires_local_session" } });
    expect(channelOf(serverB), "the ghost's approval through the tunnel changed nothing").toEqual(before);
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
  }, 60_000);

  test("no epoch, a lower one or an equal one takes nothing; a replaced primary cannot even ask", async () => {
    const before = channelOf(serverB);
    expect(before?.channel_machine_id, "B's channel is A's before anybody else asks").toBe(machineA);

    const lower = await pairAsMachine(serverB, { machineId: ghost, epoch: 7 });
    expect(lower, "epoch 7 is below B's 8: refused at the door, never approved").toEqual({ status: 409, deviceId: null });

    for (const epoch of [undefined, 8]) {
      const asked = await pairAsMachine(serverB, { machineId: ghost, epoch });
      expect(asked.deviceId, `the pairing declaring epoch ${epoch ?? "none"} was approved`).not.toBeNull();
      expect(channelOf(serverB), `epoch ${epoch ?? "none"} left B's channel alone`).toEqual(before);
    }
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
  }, 60_000);

  test("an epoch above B's takes the channel, and the machine holding it keeps it when it pairs again", async () => {
    const taken = await pairAsMachine(serverB, { machineId: ghost, epoch: 9 });
    expect(channelOf(serverB), "epoch 9 is above B's 8: the channel changed hands").toEqual({ channel_device_id: taken.deviceId, channel_machine_id: ghost });
    expect(primaryRow(serverB), "a pairing records a channel, it never moves the epoch by itself").toMatchObject({ primary_machine_id: machineA, epoch: 8 });

    // The same machine pairs a second device (its token was revoked, say) and
    // declares nothing above B's epoch: it keeps the channel it already holds.
    const again = await pairAsMachine(serverB, { machineId: ghost, epoch: 8 });
    expect(channelOf(serverB), "the machine that holds the channel keeps it").toEqual({ channel_device_id: again.deviceId, channel_machine_id: ghost });
  }, 60_000);

  test("the primary B still obeys reclaims its channel without a higher epoch", async () => {
    const reclaimed = await pairAsMachine(serverB, { machineId: machineA, epoch: 8 });
    expect(channelOf(serverB), "A is the primary B recognizes: its pairing restores its own channel").toEqual({ channel_device_id: reclaimed.deviceId, channel_machine_id: machineA });
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
  }, 60_000);

  test("a secondary holding a higher epoch pairs B and declares nothing", async () => {
    const before = channelOf(serverB);
    await stop(serverD);
    // D is a SECONDARY that knows a later epoch: it believes A is the primary
    // at 10. It must not declare itself at pairing, so its machine id and that
    // epoch never reach B.
    writePrimaryState(serverD, machineA, 10);
    await boot(serverD);
    const opened = await api<{ pairingId: string }>(serverD, "POST", "/api/machines/pair", { baseUrl: `http://127.0.0.1:${serverB.tunnelHttpPort}` });
    const { requests } = await api<{ requests: { id: string }[] }>(serverB, "GET", "/api/auth/pair/pending");
    expect(requests).toHaveLength(1);
    await api(serverB, "POST", "/api/auth/pair/approve", { requestId: requests[0]!.id });
    expect((await api<{ state: string }>(serverD, "GET", `/api/machines/pair/${opened.pairingId}`)).state).toBe("approved");
    expect(channelOf(serverB), "a secondary's pairing left B's channel exactly as it was").toEqual(before);
    expect(primaryRow(serverB)).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
  }, 120_000);

});

