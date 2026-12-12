/**
 * TWO REAL SERVERS: A SERVER THAT IS NOT THE CHANNEL'S DEVICE IS NEVER ADOPTED.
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
  QUIET_WINDOW_MS,
  makeServer,
  logOf,
  boot,
  stop,
  writePrimaryState,
  primaryRow,
  status,
  doors,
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
    ({ machineA, nodeBOnA } = await bootPairedFleet(serverA, serverB, 8));
    ({ machineD, nodeBOnD } = await pairServerD(serverD, serverB, machineA));
  }, 300_000);

  test("D, declaring a higher epoch on its own authority, is never adopted by B", async () => {
    await stop(serverD);
    // D now believes itself to be a primary at epoch 9 (a split-brain, or just
    // a confused install): its own heartbeat to B will carry that epoch.
    writePrimaryState(serverD, machineD, 9);
    await boot(serverD);
    await Bun.sleep(slackMs(QUIET_WINDOW_MS));
    expect(primaryRow(serverB), `B ignored D, which is not its channel's device\n${logOf(serverB)}`).toMatchObject({ primary_machine_id: machineA, epoch: 8 });
    // A, the real primary, is still accepted on every door.
    for (const [door, call] of Object.entries(doors(serverB))) {
      expect((await call("8")).status, `${door} with A's epoch after D's attempt`).not.toBe(409);
    }
  }, 120_000);

});

