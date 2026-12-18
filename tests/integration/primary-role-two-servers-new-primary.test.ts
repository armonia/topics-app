/**
 * TWO REAL SERVERS: A NEWLY CHOSEN PRIMARY TAKES THE CHANNEL AND REPLACES THE OLD ONE.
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
import { slackMs } from "../helpers/time-slack";
import {
  STALE_CODE,
  makeServer,
  logOf,
  boot,
  stop,
  writePrimaryState,
  primaryRow,
  channelOf,
  api,
  status,
  doors,
  pairServerD,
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
  let machineD = "";

  beforeAll(async () => {
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 8));
    // D paired B earlier, as a node: that is what makes its boot hold writes until B confirms.
    ({ machineD } = await pairServerD(serverD, serverB, machineA));
  }, 300_000);

    test("A is gone, D is chosen primary at epoch 11: it pairs B, takes the channel and is adopted, and A's epoch is now stale", async () => {
      await stop(serverA);
      await stop(serverD);
      writePrimaryState(serverD, machineD, 11);
      await boot(serverD);
      // D is the primary at 11 with B paired: it holds its writes until B confirms epoch 11 (track T9).
      // B still follows A, so B's answer does not confirm; the pairing that takes the channel back passes anyway.
      expect((await api<{ active: boolean }>(serverD, "GET", "/api/machines/primary-hold")).active, "D waits for B at boot").toBe(true);

      const opened = await api<{ pairingId: string }>(serverD, "POST", "/api/machines/pair", { baseUrl: `http://127.0.0.1:${serverB.tunnelHttpPort}` });
      const { requests } = await api<{ requests: { id: string }[] }>(serverB, "GET", "/api/auth/pair/pending");
      expect(requests).toHaveLength(1);
      const approved = await api<{ deviceId: string }>(serverB, "POST", "/api/auth/pair/approve", { requestId: requests[0]!.id });
      expect((await api<{ state: string }>(serverD, "GET", `/api/machines/pair/${opened.pairingId}`)).state).toBe("approved");
      expect(channelOf(serverB), "the new primary declared epoch 11 and took the channel").toEqual({ channel_device_id: approved.deviceId, channel_machine_id: machineD });

      // D's heartbeat now reaches B through the channel it just took.
      const until = Date.now() + slackMs(45_000);
      while (Date.now() < until && primaryRow(serverB).epoch !== 11) await Bun.sleep(500);
      expect(primaryRow(serverB), `B adopted the new primary\n${logOf(serverB)}`).toMatchObject({ primary_machine_id: machineD, epoch: 11 });
      expect(JSON.parse(readFileSync(join(serverB.root, "app-data", "primary-state.json"), "utf8"))).toMatchObject({ primaryMachineId: machineD, epoch: 11 });

      // B now answers D's probe with epoch 11 and D as its primary: D's wait for the nodes ends by itself.
      const released = Date.now() + slackMs(45_000);
      let hold = await api<{ active: boolean }>(serverD, "GET", "/api/machines/primary-hold");
      while (Date.now() < released && hold.active) {
        await Bun.sleep(500);
        hold = await api<{ active: boolean }>(serverD, "GET", "/api/machines/primary-hold");
      }
      expect(hold, `B confirmed D at epoch 11\n${logOf(serverD)}`).toMatchObject({ active: false, missing: [] });

      // A, were it to come back at 8, is now the replaced primary on every door.
      for (const [door, call] of Object.entries(doors(serverB))) {
        expect(await call("8"), `${door} with A's old epoch`).toEqual({ status: 409, code: STALE_CODE });
      }
    }, 180_000);
  });
