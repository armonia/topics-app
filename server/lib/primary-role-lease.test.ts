/**
 * MACHINE-26 (track T23): with the lease expired, every place that acts as
 * the primary does not act. A real role (`initPrimaryRole` on a DB built from
 * the migration) with a fake lease attached; each point runs once with the
 * lease expired (nothing happens) and once valid (it acts), so no case passes
 * by doing nothing at all.
 *
 * @covers MACHINE-26
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fenceInternalWrites, initPrimaryRole, isThisServerPrimary, PAIRING_MACHINE_HEADER, PRIMARY_EPOCH_HEADER, PRIMARY_MACHINE_HEADER,
  type PrimaryRole, releaseBootHold, STALE_EPOCH_CODE,
} from "../../scripts/lib/db/primary-role";
import { setPrimaryFence } from "./primary-fence";
import { retireOnStaleAnswer } from "./primary-replaced";
import { readRetired, RESTORE_STATUS_FILE } from "./primary-switch-markers";
import { INCOMING_DIR } from "./primary-switch";
import { claimPrimary } from "./primary-claim";
import { claimPrimaryLease } from "./primary-lease-claim";
import { LEASE_BUCKET_ENV, LEASE_CREDENTIALS_SECRET_ENV, LEASE_ENDPOINT_ENV } from "./primary-lease-store";
import { FakeBucket, FakeMachine } from "./primary-lease-test-support";
import { cleanupClaimFixtures, deps as claimDeps, node, readMachinesDdl, restoreFrom, useMachinesDdl } from "./primary-claim-test-support";
import { createNodeClient } from "../services/node-client";
import { runPrimarySwitch, type PrimarySwitchDeps } from "../services/primary-switch-run";
import { handlePrimaryReclaim, handlePrimarySwitch, type PrimarySwitchTriggerDeps } from "../routes/primary-switch-trigger";
import { claimLeaseFromEnv } from "../routes/primary-claim-trigger";
import {
  createNodePrimaryRouter, NODE_PRIMARY_COMMIT_PATH, NODE_PRIMARY_CONFIRM_PATH, NODE_PRIMARY_HAVE_PATH, NODE_PRIMARY_INCOMING_PATH, PRIMARY_CONFIRM_HEADER,
} from "../routes/nodes-primary";
import type { AppContext } from "../types";

const REPO = join(import.meta.dir, "..", "..");
const migration = readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261118110000-primary-state.sql"), "utf-8");
const LEASE_ENV = {
  [LEASE_ENDPOINT_ENV]: "https://lease.example.test",
  [LEASE_BUCKET_ENV]: "topics-lease",
  [LEASE_CREDENTIALS_SECRET_ENV]: "lease/credentials",
};
const dirs: string[] = [];
const openDatabases: Database[] = [];

/** The claim fixtures need the real `machines` schema, read once with DATA_DIR out of the way. */
beforeAll(() => {
  const previous = process.env.DATA_DIR;
  delete process.env.DATA_DIR;
  try { useMachinesDdl(readMachinesDdl()); } finally { if (previous !== undefined) process.env.DATA_DIR = previous; }
});

afterEach(() => {
  // Back to "no primary chosen", no lease: the next test file sees the role it expects.
  const blank = new Database(":memory:");
  openDatabases.push(blank);
  blank.exec(migration);
  initPrimaryRole({ db: blank, stateFile: join(tmpdir(), "primary-role-lease-none.json"), localMachineId: () => "m-none", log: () => {} });
  setPrimaryFence(null);
  fenceInternalWrites(false);
  releaseBootHold();
  cleanupClaimFixtures();
  for (const d of openDatabases.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The live role of this server, chosen at epoch 3, with a lease whose validity the test sets. */
function leasedRole(): { role: PrimaryRole; lease: { valid: boolean }; dir: string; logs: string[] } {
  // Whatever an earlier file left on: this one measures the role alone.
  setPrimaryFence(null);
  fenceInternalWrites(false);
  releaseBootHold();
  const dir = mkdtempSync(join(tmpdir(), "primary-role-lease-"));
  dirs.push(dir);
  const db = new Database(":memory:");
  openDatabases.push(db);
  db.exec(migration);
  const logs: string[] = [];
  const role = initPrimaryRole({ db, stateFile: join(dir, "primary-state.json"), localMachineId: () => "m-local", log: (l) => logs.push(l) });
  role.adopt({ primaryMachineId: "m-local", epoch: 3 });
  const lease = { valid: false };
  role.attachLease({ isPrimary: () => lease.valid });
  return { role, lease, dir, logs };
}

/** Source without comments: a mention in a comment is not a read. */
function code(rel: string): string {
  return readFileSync(join(REPO, rel), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("MACHINE-26 con la lease scaduta il ruolo non agisce", () => {
  test("isPrimary and isThisServerPrimary follow the lease, read again on every call", () => {
    const { role, lease } = leasedRole();
    expect(role.isPrimary()).toBe(false);
    expect(isThisServerPrimary()).toBe(false);
    lease.valid = true;
    expect(role.isPrimary()).toBe(true);
    expect(isThisServerPrimary()).toBe(true);
    lease.valid = false;
    expect(role.isPrimary()).toBe(false);
    expect(isThisServerPrimary()).toBe(false);
  });

  test("dispatcher, scheduled cards, digests and the hub decide through isThisServerPrimary and nothing else", () => {
    const gates: Record<string, string[]> = {
      "server/boot/dispatcher.ts": ["isActive: isThisServerPrimary", "scheduleEngine.start(isThisServerPrimary", "if (isThisServerPrimary()) tickScheduledCards()"],
      "server/boot/digest-wiring.ts": ["if (!isThisServerPrimary()) return;"],
      "server/boot/routers-first.ts": ["hasClients: () => wsClients.size > 0 && isThisServerPrimary()"],
    };
    for (const [file, decisions] of Object.entries(gates)) {
      const src = code(file);
      expect(src, file).toContain('import { isThisServerPrimary } from "../../scripts/lib/db/primary-role"');
      for (const d of decisions) expect(src, file).toContain(d);
      expect(src, file).not.toMatch(/getPrimaryRole\(|\.isPrimary\(|primary_state|primaryMachineId|getPrimaryLease|mayRunChannels|checkEffect/);
    }
  });

  test("outgoing and pairing headers are empty, and a call to a node carries no epoch", async () => {
    const { role, lease } = leasedRole();
    const sent: Headers[] = [];
    const client = createNodeClient({
      fetch: async (_input, init) => { sent.push(new Headers((init as RequestInit).headers)); return new Response("{}", { status: 404 }); },
      now: () => Date.now(), wait: async () => {}, version: "test", hostname: "local",
    });
    const call = () => client.readRun({ baseUrl: "https://node.example.test", token: "t", runId: "r" }).catch(() => null);

    expect(role.outgoingHeaders()).toEqual({});
    expect(role.pairingHeaders()).toEqual({});
    await call();
    expect(sent.at(-1)!.get(PRIMARY_EPOCH_HEADER)).toBeNull();
    expect(sent.at(-1)!.get(PRIMARY_MACHINE_HEADER)).toBeNull();

    lease.valid = true;
    expect(role.outgoingHeaders()).toEqual({ [PRIMARY_EPOCH_HEADER]: "3", [PRIMARY_MACHINE_HEADER]: "m-local" });
    expect(role.pairingHeaders()).toEqual({ [PAIRING_MACHINE_HEADER]: "m-local", [PRIMARY_EPOCH_HEADER]: "3" });
    await call();
    expect(sent.at(-1)!.get(PRIMARY_EPOCH_HEADER)).toBe("3");
  });

  test("a stale answer from a node does not retire this server", () => {
    const { role, lease, dir } = leasedRole();
    let restarts = 0;
    const replaced = {
      appDataDir: dir, role, machineFor: () => ({ id: "m-node", name: "node" }), restart: () => { restarts++; }, log: () => {},
    };
    const answer = { code: STALE_EPOCH_CODE, epoch: 4 };
    expect(retireOnStaleAnswer(replaced, "https://node.example.test/api/nodes/runs/r", answer)).toBeNull();
    expect(readRetired(dir)).toBeNull();
    expect(restarts).toBe(0);
    lease.valid = true;
    expect(retireOnStaleAnswer(replaced, "https://node.example.test/api/nodes/runs/r", answer)).toMatchObject({ epoch: 4, toMachineId: "m-node" });
    expect(restarts).toBe(1);
  });

  test("a planned switch is refused at the check step", async () => {
    const { role, lease, dir } = leasedRole();
    const never = () => { throw new Error("the switch went past its check"); };
    const switchDeps = {
      db: { query: never }, stateDir: dir, secretsDir: dir, appDataDir: dir, projectsDir: dir,
      role, localMachineId: "m-local", target: { id: "m-local", hostname: "local-host", name: "local" },
      drain: never, undrain: never, stillWorking: never, park: never, setFence: never, upload: never, commit: never,
      confirm: never, abandon: never, restartSelf: never, log: () => {},
    } as unknown as PrimarySwitchDeps;
    expect(await runPrimarySwitch(switchDeps)).toMatchObject({ ok: false, outcome: "refused", step: "check", error: "this server is not the primary" });
    lease.valid = true;
    // Past the primary check: the next one (the target is this computer) stops it before any effect.
    expect(await runPrimarySwitch(switchDeps)).toMatchObject({ ok: false, step: "check", error: "the target is this computer" });
  });

  test("with the lease configured, the switch and the reclaim answer 409 lease_on; without it they go on", async () => {
    const { dir } = leasedRole();
    const ctx = { APP_DATA_DIR: dir, STATE_DIR: dir, machineStore: { upsertLocal: () => ({ id: "m-local" }) } } as unknown as PrimarySwitchTriggerDeps["ctx"];
    const triggerDeps = (env: NodeJS.ProcessEnv) => ({ ctx, env, dispatcher: {} }) as unknown as PrimarySwitchTriggerDeps;
    const post = () => new Request("http://local/__daemon/primary-switch", { method: "POST", body: JSON.stringify({}) });

    const switched = await handlePrimarySwitch(post(), triggerDeps(LEASE_ENV));
    expect(switched.status).toBe(409);
    expect(await switched.json()).toMatchObject({ code: "lease_on", outcome: "refused", step: "check" });
    const reclaimed = handlePrimaryReclaim(triggerDeps(LEASE_ENV));
    expect(reclaimed.status).toBe(409);
    expect(await reclaimed.json()).toMatchObject({ code: "lease_on" });

    const free = await handlePrimarySwitch(post(), triggerDeps({}));
    expect(await free.json()).toMatchObject({ code: "invalid_input" });
    expect(await handlePrimaryReclaim(triggerDeps({})).json()).toMatchObject({ code: "not_retired" });
  });

  test("with the lease configured, the node refuses a switch bundle with 409 lease_on before staging anything", async () => {
    const { role, dir } = leasedRole();
    role.recordChannel({ deviceId: "dev-primary", machineId: "m-primary" });
    const ctx = {
      requestIdentity: () => ({ role: "owner", deviceId: "dev-primary" }),
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
      readJSON: (req: Request) => req.json(),
    } as unknown as AppContext;
    const stateDir = join(dir, "state");
    const receive = { secretsDir: join(dir, "secrets"), appDataDir: join(dir, "app-data"), dbPath: join(dir, "topics.db"), projectsDir: join(dir, "projects"), replica: {} };
    const restart = () => { throw new Error("no restart here"); };
    const router = (env: NodeJS.ProcessEnv) => createNodePrimaryRouter(ctx, { stateDir, restart, receive, env });
    const call = async (env: NodeJS.ProcessEnv, path: string, method: string, body: BodyInit) => {
      const url = new URL(`http://node${path}`);
      return await router(env)(new Request(url, { method, body }), url, url.pathname, method) as Response;
    };
    const chunk = `${NODE_PRIMARY_INCOMING_PATH}?name=topics.db&offset=0`;
    const manifest = JSON.stringify({ epoch: 4, fromMachineId: "m-primary", files: [] });
    for (const [path, method, body] of [[NODE_PRIMARY_HAVE_PATH, "POST", JSON.stringify({ files: [] })], [chunk, "PUT", "bytes"], [NODE_PRIMARY_COMMIT_PATH, "POST", manifest]] as const) {
      const res = await call(LEASE_ENV, path, method, body);
      expect(res.status, path).toBe(409);
      expect(await res.json(), path).toMatchObject({ code: "lease_on" });
    }
    expect(existsSync(join(stateDir, INCOMING_DIR))).toBe(false);
    expect(role.epoch()).toBe(3);
    // Without the lease the same chunk is staged: the refusal above is the lease's, not a broken request.
    expect((await call({}, chunk, "PUT", "bytes")).status).toBe(200);
    expect(existsSync(join(stateDir, INCOMING_DIR))).toBe(true);
  });

  test("a claim with incomplete lease settings is refused, never run around the lease", () => {
    const base = { machineId: "m-node", appDataDir: tmpdir(), readSecret: async () => null };
    expect(claimLeaseFromEnv({ ...base, env: { [LEASE_ENDPOINT_ENV]: "https://lease.example.test" } })).toMatchObject({ refused: expect.stringContaining(LEASE_BUCKET_ENV) });
    expect(claimLeaseFromEnv({ ...base, env: {} })).toEqual({ lease: null });
  });

  test("the confirmation of a restore says primary only while the lease is valid", async () => {
    const { lease, dir } = leasedRole();
    const secret = "a".repeat(64);
    mkdirSync(join(dir, "app-data"), { recursive: true });
    writeFileSync(join(dir, "app-data", RESTORE_STATUS_FILE), JSON.stringify({
      epoch: 3, confirmSha256: createHash("sha256").update(secret).digest("hex"), state: "restored", at: "now",
    }));
    const ctx = {
      requestIdentity: () => null,
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
      readJSON: (req: Request) => req.json(),
    } as unknown as AppContext;
    const receive = { secretsDir: join(dir, "secrets"), appDataDir: join(dir, "app-data"), dbPath: join(dir, "topics.db"), projectsDir: join(dir, "projects"), replica: {} };
    const router = createNodePrimaryRouter(ctx, { stateDir: join(dir, "state"), restart: () => { throw new Error("no restart here"); }, receive });
    const ask = async () => {
      const url = new URL(`http://node${NODE_PRIMARY_CONFIRM_PATH}`);
      const res = await router(new Request(url, { headers: { [PRIMARY_CONFIRM_HEADER]: secret } }), url, url.pathname, "GET") as Response;
      return res.json();
    };
    expect(await ask()).toMatchObject({ state: "restored", primary: false });
    lease.valid = true;
    expect(await ask()).toMatchObject({ state: "restored", primary: true });
  });

  test("media cleanup and temp hygiene skip their round on the role's isPrimary (timers of minutes: read from the source)", () => {
    expect(code("server/services/media-cleanup-service.ts")).toContain("getPrimaryRole()?.isPrimary() === false ? Promise.resolve(null) : runMediaCleanup(db, p)");
    expect(code("server/services/temp-hygiene-service.ts")).toContain("if (getPrimaryRole()?.isPrimary() === false) return;");
  });
});

describe("MACHINE-26 claim attraverso la lease", () => {
  /** The lease side of a claim on a fake bucket, as `claimLeaseFromEnv` wires it on a real one. */
  function claimLease(bucket: FakeBucket) {
    const machine = new FakeMachine("m-node");
    const holders: string[] = [];
    return {
      holders,
      lease: {
        begin: (opts: { force: boolean; minEpoch: number }) => claimPrimaryLease({
          store: bucket.view(machine), clocks: machine.clocks, machineId: "m-node", nonce: "claimer", sleep: async (ms) => machine.run(ms),
        }, opts),
        recordHolder: (nonce: string) => { holders.push(nonce); },
      },
    };
  }

  test("a lease that refuses the claim: nothing restored, nothing restarted, the epoch unchanged", async () => {
    const n = node();
    const { run, calls } = restoreFrom(n.replicaCopy);
    const { lease, holders } = claimLease(new FakeBucket()); // no lease object: the claim cannot take it
    const d = claimDeps(n, run, { lease });
    expect(await claimPrimary(d)).toMatchObject({ ok: false, outcome: "refused", code: "lease_missing_object" });
    expect(calls).toHaveLength(0);
    expect(d.restarts).toBe(0);
    expect(holders).toEqual([]);
    expect(n.role.epoch()).toBe(3);
    expect(existsSync(join(n.stateDir, INCOMING_DIR))).toBe(false);
  });

  test("a done state that does not land throws the restore away: lease_lost, no restart", async () => {
    const n = node();
    const bucket = new FakeBucket();
    bucket.put({ epoch: 3, machineId: "m-mac", state: "fatto", seq: 0 });
    const restore = restoreFrom(n.replicaCopy);
    // While the replica is restored, the old primary comes back and writes its next epoch.
    const run = async (command: string, env: Record<string, string>) => {
      bucket.put({ epoch: 5, machineId: "m-mac", state: "fatto", seq: 7 });
      return restore.run(command, env);
    };
    const { lease, holders } = claimLease(bucket);
    const d = claimDeps(n, run, { lease });
    expect(await claimPrimary(d)).toMatchObject({ ok: false, outcome: "refused", code: "lease_lost" });
    expect(restore.calls).toHaveLength(1);
    expect(d.restarts).toBe(0);
    expect(holders).toEqual([]);
    expect(existsSync(join(n.stateDir, INCOMING_DIR))).toBe(false);
  });

  test("a claim the lease lets through restores at the lease's epoch, records the holder and restarts", async () => {
    const n = node();
    const bucket = new FakeBucket();
    bucket.put({ epoch: 1, machineId: "m-mac", state: "fatto", seq: 0 }); // behind the role: the claim lifts it
    const { run } = restoreFrom(n.replicaCopy);
    const { lease, holders } = claimLease(bucket);
    const d = claimDeps(n, run, { lease });
    expect(await claimPrimary(d)).toMatchObject({ ok: true, outcome: "claimed", epoch: 4 });
    expect(bucket.object!.lease).toMatchObject({ epoch: 4, machineId: "m-node", state: "fatto", nonce: "claimer" });
    expect(holders).toEqual(["claimer"]);
    expect(d.restarts).toBe(1);
  });
});

describe("MACHINE-26 il ruolo segue l'epoca della lease", () => {
  test("a higher epoch is adopted and a call at the old one is refused; a lower one is ignored", () => {
    const { role, lease, logs } = leasedRole();
    lease.valid = true;
    role.followLease({ epoch: 5, machineId: "m-other" });
    expect(role.state()).toMatchObject({ epoch: 5, primaryMachineId: "m-other" });
    expect(role.isPrimary()).toBe(false); // valid lease or not, another machine is the primary now
    const stale = role.rejectStale(new Request("http://x/api/nodes/runs", { headers: { [PRIMARY_EPOCH_HEADER]: "3" } }));
    expect(stale?.status).toBe(409);
    role.followLease({ epoch: 2, machineId: "m-local" });
    expect(role.state()).toMatchObject({ epoch: 5, primaryMachineId: "m-other" });
    expect(logs.some((l) => l.includes("epoch 2") && l.includes("keeps its epoch"))).toBe(true);
  });

  test("the epoch the lease brings is on disk: a restart boots with it", () => {
    const { role, dir } = leasedRole();
    role.followLease({ epoch: 6, machineId: "m-local" });
    expect(JSON.parse(readFileSync(join(dir, "primary-state.json"), "utf-8"))).toMatchObject({ epoch: 6, primaryMachineId: "m-local" });
  });
});

describe("MACHINE-26 senza lease il ruolo è quello di prima", () => {
  test("no lease attached: the state file alone decides", () => {
    const { role, lease } = leasedRole();
    role.attachLease(null);
    lease.valid = false;
    expect(role.isPrimary()).toBe(true);
    expect(isThisServerPrimary()).toBe(true);
    expect(role.outgoingHeaders()).toEqual({ [PRIMARY_EPOCH_HEADER]: "3", [PRIMARY_MACHINE_HEADER]: "m-local" });
    role.adopt({ primaryMachineId: "m-other", epoch: 4 });
    expect(role.isPrimary()).toBe(false);
    expect(role.outgoingHeaders()).toEqual({});
  });
});
