/**
 * The Rust primary-computer modules against Bun's, on the same inputs.
 *
 *   cargo build --manifest-path native/server-fleet/Cargo.toml
 *   bun test ./native/server-fleet/parity/primary.test.ts
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import * as bh from "../../../server/lib/primary-boot-hold";
import * as fence from "../../../server/lib/primary-fence";
import * as inst from "../../../server/lib/primary-lease-instance";
import * as store from "../../../server/lib/primary-lease-store";
import { PrimaryLease } from "../../../server/lib/primary-lease";
import * as replaced from "../../../server/lib/primary-replaced";
import * as replica from "../../../server/lib/primary-replica";
import * as role from "../../../scripts/lib/db/primary-role";
import * as sw from "../../../server/lib/primary-switch";
import * as markers from "../../../server/lib/primary-switch-markers";
import { workingSetMediaRelativePaths } from "../../../scripts/lib/primary-switch-files";
import { ID_SEGMENT, INSTANCE_ENTRIES } from "../../../scripts/lib/instance-files";
import { startDriver } from "./primary";

const NOW = "2026-01-02T03:04:05.000Z";
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-primary-")));
const driver = startDriver();
let n = 0;
const fresh = (name: string) => {
  const dir = join(root, `${name}-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const put = (file: string, body: string | Uint8Array) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
};
const plain = <T>(v: T): T => (v === undefined ? null : JSON.parse(JSON.stringify(v))) as T;

afterAll(async () => {
  fence.setPrimaryFence(null);
  bh.resetBootHold();
  await driver.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("the lease object and its settings", () => {
  test("parseLeaseObject accepts and refuses the same bodies", async () => {
    const ok = { epoch: 3, machineId: "m1", state: "fatto", seq: 2 };
    const texts = [
      ok, { ...ok, state: "in_corso", from: "m0", nonce: "n", fromNonce: "f", extra: 1 }, { ...ok, state: "dimesso" },
      { ...ok, epoch: -1 }, { ...ok, epoch: 1.5 }, { ...ok, epoch: "3" }, { ...ok, epoch: 2 ** 53 }, { ...ok, machineId: "" },
      { ...ok, machineId: "x".repeat(129) }, { ...ok, machineId: "é".repeat(128) }, { ...ok, state: "done" }, { ...ok, seq: null },
      { ...ok, nonce: 4 }, { ...ok, from: null }, { ...ok, fromNonce: "x".repeat(129) }, [], null, 4, "x",
    ].map((v) => JSON.stringify(v)).concat(["", "{", '{"epoch":1.0,"machineId":"a","state":"fatto","seq":0}']);
    const bun = texts.map((t) => {
      const lease = store.parseLeaseObject(t);
      return lease ? JSON.stringify(lease) : null;
    });
    expect(await driver.ask<any>({ op: "parseLease", texts })).toEqual(bun);
  });

  test("the settings from the environment, and the refusal", async () => {
    const full = {
      [store.LEASE_ENDPOINT_ENV]: " https://store.example// ", [store.LEASE_BUCKET_ENV]: "b", [store.LEASE_CREDENTIALS_SECRET_ENV]: "s",
    };
    const cases: Record<string, string>[] = [
      {}, { [store.LEASE_BUCKET_ENV]: "  " }, full, { ...full, [store.LEASE_KEY_ENV]: "a/b.json", [store.LEASE_REGION_ENV]: "eu" },
      { [store.LEASE_BUCKET_ENV]: "b" }, { [store.LEASE_REGION_ENV]: "eu" }, { ...full, [store.LEASE_ENDPOINT_ENV]: "http://x" },
      { [store.LEASE_ENDPOINT_ENV]: "ftp://x" },
    ];
    for (const env of cases) {
      expect(await driver.ask<any>({ op: "config", env })).toEqual(plain({ config: store.leaseConfigFromEnv(env), refusal: store.leaseRefusal(env) }));
    }
  });

  test("credentials", async () => {
    const texts = [null, "", "x", "{}", "null", '{"accessKeyId":"a"}', '{"accessKeyId":"","secretAccessKey":"b"}', '{"accessKeyId":1,"secretAccessKey":"b"}', '{"accessKeyId":"a","secretAccessKey":"b","x":2}'];
    expect(await driver.ask<any>({ op: "credentials", texts })).toEqual(texts.map((t) => plain(store.parseCredentials(t))));
  });

  test("the S3 signature", async () => {
    const credentials = { accessKeyId: "AKID", secretAccessKey: "secret/+=" };
    for (const url of ["https://store.example/bucket/primary-lease.json", "https://Store.Example:8443/b%20x/a(1)'!*/é.json?b=2&a=x%20y", "http://127.0.0.1:80/b/k"]) {
      for (const [method, body] of [["GET", ""], ["PUT", '{"epoch":1,"é":"😀"}']] as const) {
        const input = { method, url, headers: { "If-Match": ' "abc" ', "content-type": "application/json" }, body, region: "auto" };
        const bun = store.signS3Request({ ...input, credentials, now: new Date(1_767_323_045_007) });
        expect(await driver.ask<any>({ op: "sign", ...input, credentials, now: 1_767_323_045_007 })).toEqual(bun);
      }
    }
  });

  test("the store over HTTP: answers, errors and what is sent", async () => {
    let answer = { status: 200, etag: '"e1"' as string | null, body: "" };
    let seen: unknown[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const h = req.headers;
        seen = [req.method, new URL(req.url).pathname, h.get("if-match"), h.get("if-none-match"), h.get("content-type"), await req.text(), !!h.get("authorization")?.startsWith("AWS4-HMAC-SHA256")];
        return new Response(answer.status === 204 ? null : answer.body, { status: answer.status, headers: answer.etag ? { etag: answer.etag } : {} });
      },
    });
    try {
      const settings = { endpoint: `http://127.0.0.1:${server.port}`, bucket: "my bucket", key: "a/lease (1).json", region: "auto", credentialsSecret: "s" };
      const secret = '{"accessKeyId":"a","secretAccessKey":"b"}';
      const lease = { epoch: 2, machineId: "m1", state: "fatto" as const, seq: 5, nonce: "n" };
      const body = JSON.stringify(lease);
      const bunStore = store.createS3LeaseStore(settings, { credentials: async () => store.parseCredentials(secret) });
      const signal = new AbortController().signal;
      const outcome = async (run: () => Promise<any>) => {
        try {
          const value = await run();
          return value.lease ? { ...value, lease: JSON.stringify(value.lease) } : value;
        } catch (e) {
          return { error: (e as Error).message };
        }
      };
      const answers = [
        { status: 200, etag: '"e1"', body }, { status: 404, etag: null, body: "" }, { status: 500, etag: null, body: "" },
        { status: 200, etag: null, body }, { status: 200, etag: '"e1"', body: "{}" }, { status: 412, etag: null, body: "" },
        { status: 409, etag: null, body: "" }, { status: 403, etag: '"e"', body: "" },
      ];
      for (const a of answers) {
        answer = a;
        for (const call of [{}, { write: lease, ifMatch: '"e0"' }, { write: lease }]) {
          const bun = await outcome(() => ("write" in call ? bunStore.write(lease, "ifMatch" in call ? { ifMatch: call.ifMatch! } : { ifNoneMatch: "*" }, signal) : bunStore.read(signal)));
          const bunSeen = seen;
          seen = [];
          expect(await driver.ask<any>({ op: "s3", settings, secret, ...call })).toEqual(bun);
          expect(seen).toEqual(bunSeen);
        }
      }
      const unreadable = await driver.ask<any>({ op: "s3", settings, secret: "nope" });
      expect(unreadable).toEqual({ error: `the secret named in ${store.LEASE_CREDENTIALS_SECRET_ENV} is missing or unreadable` });
    } finally {
      server.stop(true);
    }
  });

  test("the holder file, written by each and read by the other", async () => {
    const dir = fresh("holder");
    const bunFile = join(dir, "a", inst.LEASE_HOLDER_FILE);
    const rustFile = join(dir, "b", inst.LEASE_HOLDER_FILE);
    inst.recordLeaseHolder(bunFile, "nonce-a", 4321);
    await driver.ask<any>({ op: "recordHolder", file: rustFile, nonce: "nonce-a", pid: 4321 });
    expect(readFileSync(rustFile, "utf8")).toBe(readFileSync(bunFile, "utf8"));
    const bodies = [null, readFileSync(bunFile, "utf8"), "{", "null", '{"nonce":"","pid":1}', '{"nonce":"n","pid":1.5}', '{"nonce":"n"}', '{"nonce":"n","pid":7}'];
    for (const body of bodies) {
      const file = join(dir, "case.json");
      rmSync(file, { force: true });
      if (body !== null) writeFileSync(file, body);
      for (const [alive, self] of [[[4321, 7], 1], [[], 1], [[4321], 4321]] as const) {
        const bun = inst.predecessorNonce(file, (p) => (alive as readonly number[]).includes(p), self);
        expect(await driver.ask<any>({ op: "predecessor", file, alive, self })).toEqual(bun);
      }
    }
  });
});

type Step = Record<string, any>;

/** The same scripted bucket and clocks as the driver, around Bun's lease. */
async function bunLease(q: Record<string, any>) {
  const clocks = { s: 1000, w: 5000 };
  let object: { etag: string; lease: any } | null = null;
  let etags = 0;
  const behave: string[] = [];
  const events: unknown[] = [];
  const putObject = (lease: any) => {
    const etag = `e${++etags}`;
    object = { etag, lease: { ...lease } };
    return etag;
  };
  if (q.object) putObject(q.object);
  const next = () => {
    const how = behave.shift() ?? "";
    if (how.startsWith("slow:")) {
      const ms = Number(how.slice(5));
      clocks.s += ms;
      clocks.w += ms;
    }
    return how;
  };
  const bucket: store.LeaseStore = {
    async read() {
      if (next() === "error") throw new Error("boom");
      return object ? { kind: "found", etag: object.etag, lease: { ...object.lease } } : { kind: "missing" };
    },
    async write(lease, condition) {
      const how = next();
      if (how === "error") throw new Error("boom");
      if (how === "conflict") return { kind: "conflict" };
      const holds = "ifMatch" in condition ? object?.etag === condition.ifMatch : object === null;
      if (!holds) return { kind: "conflict" };
      const etag = putObject(lease);
      if (how === "lands-but-error") throw new Error("boom");
      return { kind: "written", etag };
    },
  };
  const lease = new PrimaryLease({
    store: q.noStore ? null : bucket,
    clocks: q.noClocks ? null : { suspendAwareMs: () => clocks.s, wallMs: () => clocks.w },
    machineId: q.machineId, nonce: "N1", predecessorNonce: q.predecessor, configProblem: q.problem,
    onAlarm: (a) => events.push(["alarm", a.kind, a.message]),
    onAcquired: (e) => events.push(["acquired", e]),
    onRetired: (l) => events.push(["retired", JSON.stringify(l)]),
  });
  const out: unknown[] = [];
  for (const step of q.steps as Step[]) {
    let result: unknown = null;
    switch (step.op) {
      case "advance": clocks.s += step.suspend ?? 0; clocks.w += step.wall ?? 0; break;
      case "tick": await lease.tick(); break;
      case "behave": behave.push(...step.how); break;
      case "put": putObject(step.object); break;
      case "isPrimary": result = lease.isPrimary(); break;
      case "writeAnyway": result = lease.writeAnyway(); break;
    }
    const status = lease.status();
    const state = object as { etag: string; lease: unknown } | null;
    out.push(plain({ result, status, events: events.splice(0), store: state ? { etag: state.etag, body: JSON.stringify(state.lease) } : null }));
  }
  return out;
}

const WINDOW = 315_000;
const tick: Step = { op: "tick" };
const advance = (suspend: number, wall = suspend): Step => ({ op: "advance", suspend, wall });
const behave = (...how: string[]): Step => ({ op: "behave", how });
const probe: Step[] = [{ op: "isPrimary" }];
const mine = { epoch: 4, machineId: "m1", state: "fatto", seq: 9 };
const other = { epoch: 5, machineId: "m2", state: "fatto", seq: 1, nonce: "Z" };
const renewals = (k: number, every = 60_000) => Array.from({ length: k }, () => [advance(every), tick]).flat();

const scenarios: Record<string, Record<string, any>> = {
  "holds, renews, expires": { object: mine, steps: [tick, ...probe, ...renewals(3), advance(280_000), ...probe, advance(30_000), ...probe] },
  "clocks apart": { object: mine, steps: [tick, advance(0, 6_000), ...probe, tick, ...probe] },
  "another holder": { object: other, steps: [tick, ...probe, { op: "writeAnyway" }, tick] },
  "another process of this machine": { object: { ...mine, nonce: "other" }, steps: [tick, ...probe] },
  "the predecessor of this folder": { object: { ...mine, nonce: "old" }, predecessor: "old", steps: [tick, ...probe] },
  "silent at boot, write anyway": { object: mine, steps: [behave("error", "error"), tick, ...probe, { op: "writeAnyway" }, ...probe, tick, advance(1_000), tick, advance(2_000), tick, ...probe] },
  "missing object": { steps: [tick, advance(500), tick, advance(600), tick, ...probe] },
  "slow boot read": { object: mine, steps: [behave("slow:10000"), tick, ...probe, advance(5_000), tick] },
  "boot write fails or loses": { object: mine, steps: [behave("", "error"), tick, advance(1_000), behave("", "conflict"), tick, tick, ...probe] },
  "a stalled transfer to this machine": { object: { ...mine, state: "in_corso", from: "m2" }, steps: [tick, ...probe, advance(WINDOW), tick] },
  "resigned at boot, resumes": { object: { ...mine, state: "dimesso" }, steps: [tick, ...probe, tick, advance(WINDOW - 1), tick, advance(1), tick, ...probe] },
  "failed renewals alarm, then recover": { object: mine, steps: [tick, behave("error", "error", "error"), ...renewals(3, 60_000), ...probe, ...renewals(2)] },
  "renewal lands late": { object: mine, steps: [tick, advance(60_000), behave("lands-but-error"), tick, advance(15_000), tick, ...probe, tick] },
  "renewal loses to another": { object: mine, steps: [tick, { op: "put", object: other }, advance(60_000), tick, ...probe] },
  "a conflict that says nothing": { object: mine, steps: [tick, advance(60_000), behave("conflict"), tick, ...probe] },
  "slow store: resigns, then resumes": {
    object: mine,
    steps: [tick, ...Array.from({ length: 30 }, () => [behave("error"), advance(15_000), tick]).flat(), ...probe, tick, ...Array.from({ length: 8 }, () => [advance(60_000), tick]).flat(), ...probe],
  },
  "resigned, a take-over lands late": {
    object: { ...mine, state: "dimesso" },
    steps: [tick, tick, advance(WINDOW), behave("", "lands-but-error"), tick, ...probe, tick, ...probe, tick],
  },
  "resigned, the take-over conflicts": { object: { ...mine, state: "dimesso" }, steps: [tick, tick, advance(WINDOW), behave("", "conflict"), tick, ...probe] },
  "resigned, someone else takes it": { object: { ...mine, state: "dimesso" }, steps: [tick, { op: "put", object: other }, tick, ...probe] },
  "our transfer stalls and is taken back": {
    object: mine,
    steps: [
      tick, { op: "put", object: { epoch: 5, machineId: "m2", state: "in_corso", seq: 10, from: "m1", fromNonce: "N1" } },
      advance(60_000), tick, ...probe, tick, tick, advance(WINDOW), tick, ...probe,
    ],
  },
  "a stalled transfer, its receiver moves the ETag first": {
    object: mine,
    steps: [
      tick, { op: "put", object: { epoch: 5, machineId: "m2", state: "in_corso", seq: 10, from: "m1", fromNonce: "N1" } },
      advance(60_000), tick, tick, { op: "put", object: other }, tick, advance(WINDOW), tick, ...probe,
    ],
  },
  "no clocks": { noClocks: true, object: mine, steps: [tick, tick, ...probe] },
  "incomplete settings": { noStore: true, problem: "missing X", steps: [tick, tick, ...probe] },
};

describe("the lease, step by step", () => {
  for (const [name, scenario] of Object.entries(scenarios)) {
    test(name, async () => {
      const q = { machineId: "m1", ...scenario };
      expect(await driver.ask<any>({ op: "lease", ...q })).toEqual(await bunLease(q));
    });
  }
});

const migration = readFileSync(join(import.meta.dir, "../../../server/db/migrations/20261118110000-primary-state.sql"), "utf8");

function roleWorld(seed: { row?: unknown[]; file?: string }) {
  const dir = fresh("role");
  const db = join(dir, "t.db");
  const d = new Database(db);
  d.exec(migration);
  if (seed.row) d.query("UPDATE primary_state SET primary_machine_id=?, epoch=?, since=?, channel_device_id=?, channel_machine_id=?").run(...(seed.row as any[]));
  d.close();
  const appDataDir = join(dir, "app");
  mkdirSync(appDataDir);
  const stateFile = join(appDataDir, "primary-state.json");
  if (seed.file !== undefined) writeFileSync(stateFile, seed.file);
  return { dir, db, appDataDir, stateFile };
}

function leftBehind(w: ReturnType<typeof roleWorld>) {
  const d = new Database(w.db);
  const row = d.query("SELECT * FROM primary_state").all();
  d.close();
  const files = readdirSync(w.appDataDir).sort().map((f) => [f, readFileSync(join(w.appDataDir, f), "utf8")]);
  return { row, files };
}

const response = async (r: Response | null) => (r ? { status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() } : null);

async function bunRole(w: ReturnType<typeof roleWorld>, steps: Step[]) {
  const events: unknown[] = [];
  const log = (line: string) => events.push(["log", line]);
  bh.resetBootHold();
  role.resetLastCallFromPrimary();
  fence.setPrimaryFence(null);
  const db = new Database(w.db);
  const r = role.initPrimaryRole({ db, stateFile: w.stateFile, localMachineId: () => "me", now: () => NOW, log });
  const out: unknown[] = [{ events: events.splice(0) }];
  for (const step of steps) {
    const req = new Request("http://x/", { headers: step.headers ?? {} });
    const caller = step.device === undefined ? null : { deviceId: step.device };
    const setFence = (state: any) => {
      fence.setPrimaryFence(state);
      db.run(`PRAGMA query_only = ${state && state.phase !== "set-aside" ? "ON" : "OFF"}`);
    };
    let result: unknown = null;
    switch (step.op) {
      case "state": result = r.state(); break;
      case "isPrimary": result = r.isPrimary(); break;
      case "adopt": try { result = r.adopt({ primaryMachineId: step.machineId, epoch: step.epoch }); } catch (e) { result = { error: (e as Error).message }; } break;
      case "follow": r.followLease(step as any); break;
      case "rejectStale": result = await response(r.rejectStale(req)); break;
      case "adoptFrom": result = r.adoptFrom(req, caller); break;
      case "guard": result = await response(role.guardNodesCall(req, caller)); break;
      case "called": result = role.lastCallFromPrimary() !== null; break;
      case "channel": result = r.channel(); break;
      case "record": r.recordChannel(step.claim); break;
      case "outgoing": result = r.outgoingHeaders(); break;
      case "pairing": result = r.pairingHeaders(); break;
      case "nodeStateHeaders": result = bh.nodeStateHeaders(r); break;
      case "startHold": bh.startBootHold({
        role: r,
        pairedNodes: () => step.nodes,
        nodeFor: (url) => step.nodes.find((x: any) => url.includes(x.id)) ?? null,
        onChange: (s) => events.push(["change", plain(s)]),
        log,
        onReleasedByHand: () => events.push(["byHand"]),
      }); break;
      case "nodeAnswer": bh.noteNodeAnswer(step.url, req.headers); break;
      case "releaseByHand": result = bh.releaseBootHoldByHand(); break;
      case "holdStatus": result = bh.bootHoldStatus(); break;
      case "gated": result = await response(fence.gatedRefusal(() => null, step.path, step.method)); break;
      case "setFence": setFence(step.state); break;
      case "holdRetired": fence.holdRetiredRole(r, log); break;
      case "reclaim": result = fence.reclaimPrimary({ appDataDir: w.appDataDir, role: r, localMachineId: "me", restart: () => events.push(["restart"]) });
        if ((result as any).ok) db.run("PRAGMA query_only = OFF"); break;
      case "stale": result = replaced.retireOnStaleAnswer({
        appDataDir: w.appDataDir, role: r,
        machineFor: (url) => (url.startsWith("http://node") ? { id: "m-node", name: "Node" } : null),
        stopReplica: step.replicaFails ? () => step.replicaFails : undefined,
        restart: () => events.push(["restart"]), now: () => NOW, log,
      }, step.url, step.body);
        if (result) db.run("PRAGMA query_only = ON"); break;
    }
    out.push(plain({ result, events: events.splice(0) }));
  }
  fence.setPrimaryFence(null);
  bh.resetBootHold();
  db.close();
  return out;
}

const epoch = (e: number | string, m?: string) => ({ "x-topics-primary-epoch": String(e), ...(m ? { "x-topics-primary-machine": m } : {}) });
const node = (e: number, p: string) => ({ "x-topics-epoch": String(e), "x-topics-primary": p });
const headerProbe: Step[] = [{ op: "state" }, { op: "isPrimary" }, { op: "outgoing" }, { op: "pairing" }, { op: "nodeStateHeaders" }, { op: "channel" }];
const retired = (phase: string) => ({ epoch: 7, toMachineId: "m9", toName: "Other", at: NOW, phase });
const paths = ["/api/tasks", "/api/nodes/x", "/api/auth/pair", "/api/machines/pair", "/api/machines/primary-hold/release", "/ws", "/ws/terminal", "/media/x", "/"];
const gated: Step[] = paths.flatMap((path) => ["GET", "post", "DELETE", "OPTIONS"].map((method) => ({ op: "gated", path, method })));

const roleScenarios: Record<string, { seed: Parameters<typeof roleWorld>[0]; steps: Step[] }> = {
  "a fresh computer": { seed: {}, steps: [...headerProbe, { op: "rejectStale", headers: epoch(0) }, { op: "adopt", machineId: "me", epoch: 0 }, ...headerProbe] },
  "the file wins when higher": { seed: { row: ["a", 1, "s1", null, null], file: '{"primaryMachineId":"me","epoch":3,"since":"s3"}' }, steps: headerProbe },
  "the database wins, the file is repaired": { seed: { row: ["a", 4, "s4", null, null], file: '{"primaryMachineId":"me","epoch":3}' }, steps: headerProbe },
  "a broken file": { seed: { row: ["me", 2, null, null, null], file: "{" }, steps: headerProbe },
  "epochs only go up": {
    seed: { row: ["me", 5, "s", null, null] },
    steps: [
      { op: "adopt", machineId: "", epoch: 9 }, { op: "adopt", machineId: "x", epoch: 4 }, { op: "adopt", machineId: "x", epoch: 5 },
      { op: "adopt", machineId: "me", epoch: 5 }, { op: "follow", machineId: "x", epoch: 3 }, { op: "follow", machineId: "me", epoch: 5 },
      { op: "follow", machineId: "x", epoch: 5 }, { op: "follow", machineId: "x", epoch: 6 }, ...headerProbe,
      ...["", "  ", "x", "-1", "5.5", "5", " 6 ", "99999999999999999999"].map((v) => ({ op: "rejectStale", headers: epoch(v) })),
    ],
  },
  "the channel and who may move the epoch": {
    seed: { row: ["me", 1, "s", null, null] },
    steps: [
      { op: "adoptFrom", headers: epoch(3, "p"), device: "d1" },
      { op: "record", claim: { deviceId: "d1", machineId: "p", epoch: null } }, { op: "channel" },
      { op: "record", claim: { deviceId: "d2", machineId: "q" } }, { op: "record", claim: { deviceId: "d2", machineId: "q", epoch: 1 } },
      { op: "adoptFrom", headers: epoch(3, "p") }, { op: "adoptFrom", headers: epoch(3, "p"), device: "d2" },
      { op: "adoptFrom", headers: epoch(1, "p"), device: "d1" }, { op: "guard", headers: epoch(0), device: "d1" }, { op: "called" },
      { op: "guard", headers: epoch(3, "p"), device: "d1" }, { op: "called" }, ...headerProbe,
      { op: "record", claim: { deviceId: "d3", machineId: "p" } }, { op: "channel" }, { op: "record", claim: { deviceId: "d4", machineId: "q", epoch: 4 } }, { op: "channel" },
      { op: "adoptFrom", headers: epoch(5), device: "d4" }, { op: "adoptFrom", headers: epoch(6, "x".repeat(200)), device: "d4" }, ...headerProbe,
    ],
  },
  "the wait for the nodes": {
    seed: { row: ["me", 2, "s", null, null] },
    steps: [
      { op: "holdStatus" }, { op: "releaseByHand" },
      { op: "startHold", nodes: [{ id: "n1", name: "One" }, { id: "n2", name: "Two" }] }, { op: "isPrimary" }, ...gated,
      { op: "nodeAnswer", url: "http://elsewhere/api/nodes", headers: node(2, "me") }, { op: "nodeAnswer", url: "http://n1/api/nodes", headers: node(1, "me") },
      { op: "nodeAnswer", url: "http://n1/api/nodes", headers: node(2, "x") }, { op: "nodeAnswer", url: "http://n1/api/nodes", headers: node(2, "me") },
      { op: "holdStatus" }, { op: "gated", path: "/api/tasks", method: "POST" },
      { op: "nodeAnswer", url: "http://n2/api/nodes", headers: node(2, "me") }, { op: "holdStatus" },
      { op: "startHold", nodes: [{ id: "n1", name: "One" }] }, { op: "releaseByHand" }, { op: "holdStatus" },
    ],
  },
  "the fence, by phase": {
    seed: { row: ["me", 2, "s", null, null] },
    steps: ["sent", "set-aside", "uncertain"].flatMap((phase) => [{ op: "setFence", state: retired(phase) }, ...gated]),
  },
  "a retired marker holds the role, even with the database read-only": {
    seed: { row: ["me", 2, "s", null, null] },
    steps: [{ op: "setFence", state: retired("sent") }, { op: "holdRetired" }, ...headerProbe, { op: "holdRetired" }],
  },
  "replaced while away": {
    seed: { row: ["me", 2, "s", null, null] },
    steps: [
      { op: "stale", url: "http://node/api/nodes/x", body: null }, { op: "stale", url: "http://node/x", body: { code: "other", epoch: 9 } },
      { op: "stale", url: "http://node/x", body: { code: "stale_primary_epoch", epoch: 2 } }, { op: "stale", url: "http://node/x", body: { code: "stale_primary_epoch", epoch: 2.5 } },
      { op: "stale", url: "http://stranger/x", body: { code: "stale_primary_epoch", epoch: 9 } },
      { op: "stale", url: "http://node/x", body: { code: "stale_primary_epoch", epoch: 9 }, replicaFails: "exit 1" },
      { op: "stale", url: "http://node/x", body: { code: "stale_primary_epoch", epoch: 10 } }, ...headerProbe, { op: "gated", path: "/api/tasks", method: "POST" },
      { op: "reclaim" },
    ],
  },
  "reclaim": { seed: { row: ["me", 2, "s", null, null] }, steps: [{ op: "reclaim" }] },
};

describe("the role, the boot wait and the fence", () => {
  for (const [name, { seed, steps }] of Object.entries(roleScenarios)) {
    test(name, async () => {
      const a = roleWorld(seed);
      const b = roleWorld(seed);
      const bun = await bunRole(a, steps);
      let rust = await driver.ask<any>({ op: "role", db: b.db, stateFile: b.stateFile, appDataDir: b.appDataDir, localId: "me", steps });
      // What only the server process can see: the database handle and the file it opens.
      rust = rust.map((s: any) => ({ ...s, events: s.events.filter((e: any[]) => e[0] !== "readOnly" && e[0] !== "retiredFile") }));
      expect(rust).toEqual(bun);
      expect(leftBehind(b)).toEqual(leftBehind(a));
    });
  }

  test("reclaim out of each phase of a marker on disk", async () => {
    for (const phase of ["sent", "uncertain", "pending-set-aside", "set-aside", "fencing", "nonsense"]) {
      const seed = { row: ["m9", 7, "s", null, null] };
      const [a, b] = [roleWorld(seed), roleWorld(seed)];
      for (const w of [a, b]) writeFileSync(join(w.appDataDir, "primary-retired.json"), JSON.stringify(retired(phase)));
      const bun = await bunRole(a, [{ op: "reclaim" }]);
      const rust = await driver.ask<any>({ op: "role", db: b.db, stateFile: b.stateFile, appDataDir: b.appDataDir, localId: "me", steps: [{ op: "reclaim" }] });
      rust[1].events = rust[1].events.filter((e: any[]) => e[0] !== "readOnly" && e[0] !== "retiredFile");
      expect(rust).toEqual(bun);
      expect(leftBehind(b)).toEqual(leftBehind(a));
    }
  });

  test("node headers and who is asked", async () => {
    const headers: Record<string, string>[] = [{}, node(3, "p"), { "x-topics-epoch": " 4 " }, { "x-topics-epoch": "4.0", "x-topics-primary": "  " }, { "x-topics-primary": "x".repeat(129) }];
    const rows = [
      { id: "me", name: "Me", baseUrl: "http://a" }, { id: "n", name: "N", baseUrl: "http://b" }, { id: "c", name: "C", baseUrl: "cloud:x" },
      { id: "e", name: "E", baseUrl: null }, { id: "f", name: "F", baseUrl: "" }, { id: "no-token", name: "T", baseUrl: "http://c" },
    ];
    expect(await driver.ask<any>({ op: "nodeRules", headers, rows })).toEqual(plain({
      states: headers.map((h) => bh.readNodeState(new Headers(h))),
      paired: bh.pairedNodesForHold(rows, "me", (id) => (id === "no-token" ? null : "t"), (u) => u.startsWith("cloud:")),
    }));
  });

  test("what a retired server refuses", async () => {
    const cases = ["sent", "set-aside"].flatMap((phase) => paths.concat("/api", "/wsx").flatMap((p) => ["GET", "HEAD", "options", "PUT"].map((m) => [p, m, phase])));
    expect(await driver.ask<any>({ op: "retiredMatrix", cases })).toEqual(cases.map(([p, m, phase]) => sw.isRefusedWhenRetired(p!, m!, phase as any)));
  });

  test("the two markers, written by each and read by the other", async () => {
    const [a, b] = [fresh("marks"), fresh("marks")];
    const state = retired("pending-set-aside") as markers.RetiredState;
    markers.writeRetired(a, state);
    await driver.ask<any>({ op: "writeRetired", dir: b, state });
    expect(readFileSync(join(b, markers.RETIRED_FILE), "utf8")).toBe(readFileSync(join(a, markers.RETIRED_FILE), "utf8"));
    const status = { epoch: 3, confirmSha256: "h", state: "restored" as const, warning: "w" };
    markers.writeRestoreStatus(a, status, () => NOW);
    await driver.ask<any>({ op: "writeStatus", dir: b, status });
    expect(readFileSync(join(b, markers.RESTORE_STATUS_FILE), "utf8")).toBe(readFileSync(join(a, markers.RESTORE_STATUS_FILE), "utf8"));
    for (const body of ["{", "null", "{}", JSON.stringify(state), JSON.stringify({ epoch: 1, toMachineId: "" }), JSON.stringify({ epoch: 1, toMachineId: "x", phase: "fencing", at: 3 }), JSON.stringify({ ...status, state: "no" }), JSON.stringify(status), JSON.stringify({ ...status, epoch: 1.5 })]) {
      writeFileSync(join(a, markers.RETIRED_FILE), body);
      writeFileSync(join(a, markers.RESTORE_STATUS_FILE), body);
      expect(await driver.ask<any>({ op: "readRetired", dir: a })).toEqual(plain(markers.readRetired(a)));
      expect(await driver.ask<any>({ op: "readStatus", dir: a })).toEqual(plain(markers.readRestoreStatus(a)));
    }
    const hash = createHash("sha256").update("s3cret").digest("hex");
    for (const [h, secret] of [[hash, "s3cret"], [hash, "other"], ["short", "s3cret"]] as const) {
      expect(await driver.ask<any>({ op: "confirms", hash: h, secret })).toBe(markers.confirmsRestore({ confirmSha256: h }, secret));
    }
  });

  test("replica commands and who watches the database", async () => {
    for (const command of ["true", "exit 3", "kill -9 $$", "kill -TERM $$", "no-such-command-here"]) {
      const log: string[] = [];
      const failure = replica.runReplicaCommand("stop", command, (l) => log.push(l));
      expect(await driver.ask<any>({ op: "replica", what: "stop", command })).toEqual({ failure, log });
    }
    const dir = fresh("watch");
    const db = join(dir, "topics.db");
    writeFileSync(db, "");
    for (const holders of [[], [1, 2]]) expect(await driver.ask<any>({ op: "watching", db, holders })).toEqual(replica.replicaWatching(db, () => holders));
    mkdirSync(join(dir, ".topics.db-litestream"));
    expect(await driver.ask<any>({ op: "watching", db, holders: [] })).toEqual(replica.replicaWatching(db, () => []));
  });
});

// --- The switch -----------------------------------------------------------

const instance = { entries: INSTANCE_ENTRIES, idSegment: ID_SEGMENT };
const SESSION = "11111111-2222-3333-4444-555555555555";
const OTHER_SESSION = "99999999-2222-3333-4444-555555555555";
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function makeDb(path: string, media: string, blobs: Record<string, string>) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE tasks (id INTEGER, preview_image TEXT); CREATE TABLE messages (content TEXT, blocks BLOB);
    CREATE TABLE topics (session_key TEXT); CREATE TABLE claude_code_sessions (session_key TEXT, claude_session_id TEXT);
    CREATE TABLE task_comments (media TEXT); CREATE TABLE ui_state (value TEXT);
    CREATE VIRTUAL TABLE search USING fts5(body);
  `);
  const compressed = Bun.zstdCompressSync(Buffer.from(`see ${media}/blob.png now`), { level: 3 });
  blobs[Buffer.from(compressed).toString("base64")] = `see ${media}/blob.png now`;
  db.query("INSERT INTO tasks VALUES (1, ?), (2, ?)").run(`${media}/preview.png`, "~/app/media/tilde.png");
  db.query("INSERT INTO messages VALUES (?, ?)").run(`MEDIA:${media}/sweep.txt\nsee \`${media}/a shot (1).png\` and /media/sub%20dir/url.png, /api/media?path=${encodeURIComponent(`${media}/api.png`)} file://${media}/file.png`, compressed);
  db.query("INSERT INTO topics VALUES ('k1'), ('k2')").run();
  db.query("INSERT INTO claude_code_sessions VALUES ('k1', ?), ('k2', 'not-a-session'), ('k9', ?)").run(SESSION, OTHER_SESSION);
  db.query("INSERT INTO task_comments VALUES (?), ('nope')").run(JSON.stringify([`${media}/comment.png`, "", 3, `${media}/nfd-é.png`]));
  db.query("INSERT INTO ui_state VALUES (?)").run(JSON.stringify({ p: `${media}/panel.html` }).replace(/\//g, "\\/"));
  db.query("INSERT INTO search VALUES (?)").run(`${media}/uncited.png`);
  db.close();
}

function instanceTree(base: string, blobs: Record<string, string>) {
  const home = join(base, "home");
  const dirs = { stateDir: join(base, "state"), secretsDir: join(base, "secrets"), appDataDir: join(home, "app"), dataDir: join(base, "state/data") };
  const media = join(dirs.appDataDir, "media");
  const projectsDir = join(base, "projects");
  for (const [file, body] of [
    ["state/nodes/n1.token", "t"], ["state/nodes/delegated/a/b.token", "d"], ["state/nodes/not listed", "x"], ["state/license-token", "l"],
    ["state/installation-id", "old-id"], ["state/memory/topic:1.md", "m"], ["state/memory/bad.txt", "x"], ["state/.state/vapid-keys.json", "{}"],
    ["home/app/agent-engine.json", "{}"], ["state/uploads/u 1.bin", "u"], ["state/uploads/.hidden", "h"], ["state/context-files/t1/c.txt", "c"],
    ["state/data/views/v1.json", "{}"], [`state/data/claude-transcripts/${SESSION}.jsonl`, "kept"], ["state/data/claude-transcripts/only-kept.jsonl", "k"],
    [`projects/-p/${SESSION}.jsonl`, "one\n"], [`projects/-p/${SESSION}/subagents/s.jsonl`, "sub"], [`projects/-p/${OTHER_SESSION}.jsonl`, "x"],
  ] as const) put(join(base, file), body);
  for (const name of ["preview.png", "tilde.png", "sweep.txt", "a shot (1).png", "sub dir/url.png", "api.png", "file.png", "comment.png", "nfd-é.png", "panel.html", "blob.png", "uncited.png", "recent.png", "😀.png"]) {
    put(join(media, name), name);
    if (name !== "recent.png") utimesSync(join(media, name), new Date("2020-01-01"), new Date("2020-01-01"));
  }
  symlinkSync(join(base, "state/license-token"), join(media, "link.png"));
  const db = join(base, "topics.db");
  makeDb(db, media, blobs);
  return { home, dirs, media, projectsDir, db };
}

const byName = (files: sw.BundleSource[]) => [...files].sort((a, b) => (a.name < b.name ? -1 : 1));

/** Every file and folder under `base` with its mode and bytes; the database by its rows. */
function tree(base: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(base, path);
      if (entry.isDirectory()) {
        out[`${name}/`] = (statSync(path).mode & 0o777).toString(8);
        walk(path);
      } else if (entry.isFile()) {
        const mode = (statSync(path).mode & 0o777).toString(8);
        const bytes = readFileSync(path);
        out[name] = `${mode} ${bytes.subarray(0, 15).toString() === "SQLite format 3" ? "sqlite" : sha(bytes.toString().split(base).join("ROOT"))}`;
      } else out[name] = "link";
    }
  };
  walk(base);
  return out;
}

describe("the switch", () => {
  test("which bundle names a receiver accepts", async () => {
    const names = [
      "topics.db", "topics.db-wal", "state/nodes/a_b-1.token", "state/nodes/a.model-token.sha256", "state/nodes/delegated/a/b.token", "state/nodes/../x.token",
      "state/license-token", "secrets/installation-id", "state/installation-id", "state/memory/topic:x.md", "state/.state/claude-cloud-runs.json",
      "state/.state/other.json", "app-data/agent-engine.json", "app-data/decision-digest.json", "media/a b/é.png", "media/.hidden", "media/a/../b", "media/a//b",
      "media/a\nb", "media/a\\b", `media/${"x".repeat(255)}`, `media/${"x".repeat(256)}`, `media/${"é".repeat(255)}`, "uploads/x", "context-files/t:1/f", "context-files/t/1",
      "views/a.json", "views/a b.json", "claude-transcripts/abc.jsonl", "transcripts/-p/abc.jsonl", "transcripts/-p/abc/sub/f.json", "transcripts/.p/abc.jsonl",
      "transcripts/-p/.x/f", "transcripts/abc.jsonl", "code/x", "media/", "", "topics.db ", "state/license-token\n",
    ];
    expect(await driver.ask<any>({ op: "bundleTargets", ...instance, names })).toEqual(names.map((x) => plain(sw.bundleTarget(x))));
  });

  test("what the sender collects, the media working set included", async () => {
    const blobs: Record<string, string> = {};
    const t = instanceTree(fresh("collect"), blobs);
    const home = process.env.HOME;
    const db = new Database(t.db, { readonly: true });
    try {
      const transcripts = sw.collectTranscripts(db, t.projectsDir);
      const realHome = t.home;
      // Bun reads the home folder of the process; `~` citations resolve against it on both sides.
      const working = workingSetMediaRelativePaths(db, t.media, { homeDir: realHome });
      const attachments = sw.collectAttachmentFiles(t.dirs, transcripts);
      const whole = sw.collectAttachmentFiles(t.dirs, []);
      const rust = await driver.ask<any>({ op: "collect", ...instance, blobs, dirs: t.dirs, db: t.db, projectsDir: t.projectsDir, home: realHome, media: t.media });
      expect(rust.working).toEqual(working);
      expect(rust.working).not.toContain("uncited.png");
      expect(byName(rust.state)).toEqual(byName(sw.collectStateFiles(t.dirs)));
      expect(byName(rust.transcripts)).toEqual(byName(transcripts));
      expect(byName(rust.whole)).toEqual(byName(whole));
      // With a database, only the working set of `media/` travels.
      const cited = new Set(working.map((w) => `media/${w}`));
      expect(byName(rust.attachments)).toEqual(byName(attachments.filter((f) => !f.name.startsWith("media/") || cited.has(f.name))));
    } finally {
      db.close();
      process.env.HOME = home;
    }
  });

  test("staging chunks: order, offsets and names", async () => {
    const [a, b] = [fresh("chunk"), fresh("chunk")];
    const steps: [string, number, string][] = [
      ["media/x.png", 0, "abc"], ["media/x.png", 3, "def"], ["media/x.png", 2, "zz"], ["media/x.png", 0, "new"], ["../x", 0, "a"],
      ["topics.db", 0, "db"], ["media/x.png", 3, "gone"],
    ];
    for (const [name, offset, text] of steps) {
      let bun: unknown;
      try { bun = { size: sw.writeIncomingChunk(a, name, offset, Buffer.from(text)) }; } catch (e) { bun = { threw: (e as Error).message }; }
      expect(await driver.ask<any>({ op: "chunk", ...instance, stateDir: b, name, offset, text })).toEqual(bun);
    }
    expect(tree(b)).toEqual(tree(a));
  });

  /** A receiver with its own data and a staged bundle from the sender. */
  function staged(label: string) {
    const base = fresh(label);
    const dirs = { stateDir: join(base, "state"), secretsDir: join(base, "secrets"), appDataDir: join(base, "app"), dbPath: join(base, "state/data/topics.db"), projectsDir: join(base, "projects") };
    const source = fresh("source");
    makeDb(join(source, "topics.db"), "/nowhere", {});
    const content: Record<string, Uint8Array> = {
      "topics.db": readFileSync(join(source, "topics.db")),
      "state/nodes/n1.token": Buffer.from("new-token"),
      "secrets/installation-id": Buffer.from("new-id"),
      "media/same.png": Buffer.from("same"),
      "media/changed.png": Buffer.from("new picture"),
      "media/linked/out.png": Buffer.from("escape"),
      "media/kept.png": Buffer.from("never lost"),
      [`transcripts/-p/${SESSION}.jsonl`]: Buffer.from("a\nb\n"),
      [`transcripts/-p/${OTHER_SESSION}.jsonl`]: Buffer.from("short\n"),
      "transcripts/-p/diverged.jsonl": Buffer.from("sender side\n"),
      "claude-transcripts/abc.jsonl": Buffer.from("kept copy"),
      "uploads/pre.bin": Buffer.from("copied ahead"),
    };
    for (const [name, bytes] of Object.entries(content)) {
      if (name === "media/kept.png" || name === "uploads/pre.bin") continue;
      put(join(dirs.stateDir, "primary-incoming", name), bytes);
    }
    put(join(dirs.stateDir, "primary-precopy/uploads/pre.bin"), content["uploads/pre.bin"]!);
    put(join(dirs.appDataDir, "media/kept.png"), content["media/kept.png"]!);
    put(join(dirs.appDataDir, "media/same.png"), "same");
    put(join(dirs.appDataDir, "media/changed.png"), "old picture");
    put(join(base, "elsewhere/keep"), "k");
    symlinkSync(join(base, "elsewhere"), join(dirs.appDataDir, "media/linked"));
    put(join(dirs.stateDir, "nodes/n1.token"), "old-token");
    put(join(dirs.projectsDir, `-p/${SESSION}.jsonl`), "a\n");
    put(join(dirs.projectsDir, `-p/${OTHER_SESSION}.jsonl`), "short\nlonger\n");
    put(join(dirs.projectsDir, "-p/diverged.jsonl"), "receiver side\n");
    makeDb(dirs.dbPath, "/nowhere", {});
    put(join(dirs.appDataDir, "primary-retired.json"), JSON.stringify(retired("set-aside")));
    const manifest = {
      version: 1, epoch: 8, toMachineId: "me", toHostname: "host", fromMachineId: "m9", createdAt: NOW,
      counts: { tasks: 2, messages: 1, topics: 2 },
      files: Object.entries(content).map(([name, bytes]) => ({ name, size: bytes.length, sha256: sha(bytes), mtimeMs: 1000 })),
      confirmSha256: sha("s"),
    };
    return { base, dirs, manifest };
  }
  const receiveOf = (d: ReturnType<typeof staged>["dirs"], extra: object = {}) => ({ secretsDir: d.secretsDir, appDataDir: d.appDataDir, dbPath: d.dbPath, projectsDir: d.projectsDir, replica: {}, holders: [], ...extra });
  const bunReceive = (d: ReturnType<typeof staged>["dirs"], extra: { replica?: object; holders?: number[] } = {}) => ({
    secretsDir: d.secretsDir, appDataDir: d.appDataDir, dbPath: d.dbPath, projectsDir: d.projectsDir,
    replica: extra.replica ?? {}, holdersOf: () => extra.holders ?? [], now: () => NOW,
  });

  test("commit: every verdict, and what it leaves", async () => {
    type Case = { manifest?: (m: any) => any; epoch?: number; free?: number; receive?: any; before?: (base: string) => void };
    const file = (m: any, name: string, patch: object) => ({ ...m, files: m.files.map((f: any) => (f.name === name ? { ...f, ...patch } : f)) });
    const cases: Record<string, Case> = {
      ok: { receive: {} },
      "without the receiver checks": {},
      "version": { manifest: (m) => ({ ...m, version: 2 }) },
      "no files": { manifest: (m) => ({ ...m, files: "x" }) },
      "wrong machine": { manifest: (m) => ({ ...m, toHostname: "other" }) },
      "stale": { epoch: 8 },
      "epoch not a number": { manifest: (m) => ({ ...m, epoch: "9" }) },
      "no db": { manifest: (m) => ({ ...m, files: m.files.slice(1) }) },
      "bad name": { manifest: (m) => ({ ...m, files: [...m.files, { name: "code/x", size: 1, sha256: "x" }] }) },
      "no space": { free: 10 },
      "no hash": { receive: {}, manifest: (m) => ({ ...m, confirmSha256: "abc" }) },
      "replica unmanaged": { receive: { holders: [1], replica: { stop: "true" } } },
      "replica managed": { receive: { holders: [1], replica: { stop: "true", start: "true" } } },
      "incomplete": { receive: {}, manifest: (m) => file(m, "media/changed.png", { size: 3 }) },
      "hash mismatch": { manifest: (m) => file(m, "media/changed.png", { sha256: "0".repeat(64) }) },
      "not adopted without the receiver checks": { before: (base) => rmSync(join(base, "state/primary-precopy"), { recursive: true }) },
      "integrity": { manifest: (m) => file(m, "topics.db", { size: 4, sha256: sha("nope") }), before: (base) => put(join(base, "state/primary-incoming/topics.db"), "nope") },
      "counts": { manifest: (m) => ({ ...m, counts: { tasks: 1, messages: 1, topics: 2 } }) },
    };
    for (const [name, c] of Object.entries(cases)) {
      const [a, b] = [staged("commit"), staged("commit")];
      c.before?.(a.base);
      c.before?.(b.base);
      // One manifest for both: the two databases differ only by the bytes each side wrote.
      put(join(b.dirs.stateDir, "primary-incoming/topics.db"), readFileSync(join(a.dirs.stateDir, "primary-incoming/topics.db")));
      const manifest = c.manifest ? c.manifest(a.manifest) : a.manifest;
      const bun = await sw.commitIncoming(a.dirs.stateDir, manifest, {
        hostname: "host", epoch: c.epoch ?? 5, freeBytes: () => c.free ?? Number.MAX_SAFE_INTEGER,
        receive: c.receive ? bunReceive(a.dirs, c.receive) : undefined,
      });
      let rust = await driver.ask<any>({
        op: "commit", ...instance, stateDir: b.dirs.stateDir, manifest, hostname: "host", epoch: c.epoch ?? 5, free: c.free,
        ...(c.receive ? { receive: receiveOf(b.dirs, c.receive) } : {}),
      });
      rust = JSON.parse(JSON.stringify(rust).split(b.base).join(a.base));
      const want = plain(bun) as any;
      // The integrity message is SQLite's own wording, worded by each driver.
      if (name === "integrity") expect([rust.ok, rust.code, name]).toEqual([want.ok, want.code, name]);
      else expect([name, rust]).toEqual([name, want]);
      expect(tree(b.dirs.stateDir)).toEqual(tree(a.dirs.stateDir));
      expect(tree(b.dirs.appDataDir)).toEqual(tree(a.dirs.appDataDir));
    }
  });

  test("names already copied", async () => {
    const [a, b] = [staged("copied"), staged("copied")];
    const files = a.manifest.files;
    for (const receive of [false, true]) {
      const bun = await sw.namesAlreadyCopied(a.dirs.stateDir, files, receive ? bunReceive(a.dirs) : undefined);
      expect(await driver.ask<any>({ op: "copied", ...instance, stateDir: b.dirs.stateDir, files, ...(receive ? { receive: receiveOf(b.dirs) } : {}) })).toEqual(bun);
    }
  });

  const logOf = (lines: string[], base: string) => lines.map((l) => l.split(base).join("ROOT"));

  async function applyBoth(a: ReturnType<typeof staged>, b: ReturnType<typeof staged>, extra: { replica?: object; holders?: number[]; holdersInTurn?: number[][] } = {}) {
    const turns = [...(extra.holdersInTurn ?? [])];
    const lines: string[] = [];
    let bun: any;
    try {
      bun = { applied: sw.applyPendingPrimaryChange({ ...a.dirs, replica: extra.replica, holdersOf: () => turns.shift() ?? extra.holders ?? [], now: () => NOW, log: (l) => lines.push(l) }) };
    } catch (e) {
      bun = { threw: (e as Error).message.split(a.base).join("ROOT") };
    }
    const rust = await driver.ask<any>({ op: "apply", ...instance, ...b.dirs, replica: extra.replica ?? {}, holders: extra.holders ?? [], holdersInTurn: extra.holdersInTurn ?? [] });
    expect(logOf(rust.log, b.base)).toEqual(logOf(lines, a.base));
    delete rust.log;
    if (rust.threw) rust.threw = rust.threw.split(b.base).join("ROOT");
    expect(rust).toEqual(bun);
    expect(tree(b.base)).toEqual(tree(a.base));
  }

  async function committed(label: string) {
    const [a, b] = [staged(label), staged(label)];
    // The same database bytes on both sides, then each side commits its own.
    for (const name of ["state/primary-incoming/topics.db", "state/data/topics.db"]) put(join(b.base, name), readFileSync(join(a.base, name)));
    for (const x of [a, b]) {
      const verdict = await sw.commitIncoming(x.dirs.stateDir, a.manifest, { hostname: "host", epoch: 5, receive: bunReceive(x.dirs) });
      expect(verdict.ok).toBe(true);
    }
    return [a, b] as const;
  }

  test("apply restores what Bun committed, the same files in the same places", async () => {
    const [a, b] = await committed("apply");
    for (const x of [a, b]) for (const file of ["-p/diverged.jsonl"]) utimesSync(join(x.dirs.projectsDir, file), new Date(5000), new Date(5000));
    await applyBoth(a, b, { replica: { stop: "true", start: "exit 2" } });
    expect(existsSync(`${b.dirs.dbPath}.prima-8`)).toBe(true);
    expect(readFileSync(join(b.base, "elsewhere/keep"), "utf8")).toBe("k");
    // A second boot finds nothing to do.
    await applyBoth(a, b);
  });

  test("apply fails the same way: replica stop, replica commands, a name refused", async () => {
    for (const [extra, patch] of [
      [{ replica: { stop: "exit 1", start: "true" } }, null],
      [{ holders: [1] }, null],
      [{ holders: [1], replica: { stop: "true", start: "true" } }, null],
      [{}, { files: [{ name: "code/x", size: 1, sha256: "x" }] }],
    ] as const) {
      const [a, b] = await committed("apply-fail");
      if (patch) for (const x of [a, b]) writeFileSync(join(x.dirs.stateDir, "primary-incoming/manifest.json"), JSON.stringify({ ...a.manifest, ...patch }));
      await applyBoth(a, b, extra);
    }
  });

  test("a supervisor that brings the replica back: the database is not replaced", async () => {
    // The holders are asked: is it watched, after the stop, before the rename, once set aside (per file).
    for (const holdersInTurn of [[[], [9]], [[], [], [9]], [[], [], [], [9]]]) {
      const [a, b] = await committed("supervisor");
      const before = readFileSync(a.dirs.dbPath);
      await applyBoth(a, b, { replica: { stop: "true", start: "true" }, holdersInTurn });
      expect(readFileSync(a.dirs.dbPath).equals(before)).toBe(true);
      expect(existsSync(`${b.dirs.dbPath}.prima-8`)).toBe(false);
    }
  });

  test("a copy that fails at the restore: the receiver keeps its own database and says so", async () => {
    const [a, b] = await committed("copy-fails");
    for (const x of [a, b]) {
      rmSync(x.dirs.secretsDir, { recursive: true, force: true });
      put(x.dirs.secretsDir, "a file where the folder goes");
    }
    const lines: string[] = [];
    expect(() => sw.applyPendingPrimaryChange({ ...a.dirs, holdersOf: () => [], now: () => NOW, log: (l) => lines.push(l) })).toThrow();
    const rust = await driver.ask<any>({ op: "apply", ...instance, ...b.dirs, replica: {}, holders: [] });
    expect(rust.threw).toBeString();
    for (const x of [a, b]) {
      expect(markers.readRestoreStatus(x.dirs.appDataDir)?.state).toBe("failed");
      expect(existsSync(`${x.dirs.dbPath}.prima-8`)).toBe(false);
      expect(existsSync(join(x.dirs.appDataDir, "primary-state.json"))).toBe(false);
      rmSync(join(x.dirs.appDataDir, "primary-restore.json"));
    }
    expect(tree(b.base)).toEqual(tree(a.base));
  });

  test("apply sets aside what was handed over, and drops unfinished uploads", async () => {
    for (const phase of ["pending-set-aside", "sent", "set-aside"]) {
      const [a, b] = [staged("aside"), staged("aside")];
      for (const x of [a, b]) {
        writeFileSync(join(x.dirs.appDataDir, "primary-retired.json"), JSON.stringify(retired(phase)));
        put(join(x.dirs.stateDir, "primary-outgoing/topics.db"), "copy");
        put(join(x.dirs.secretsDir, "installation-id"), "id");
        put(join(x.dirs.stateDir, "installation-id"), "older id");
        chmodSync(join(x.dirs.secretsDir, "installation-id"), 0o600);
      }
      put(join(b.dirs.dbPath), readFileSync(a.dirs.dbPath));
      await applyBoth(a, b);
    }
  });

  test("a snapshot of the live database, and verifying one", async () => {
    const dir = fresh("snap");
    makeDb(join(dir, "live.db"), "/nowhere", {});
    const db = new Database(join(dir, "live.db"));
    const counts = sw.snapshotDatabase(db, join(dir, "bun/topics.db"));
    db.close();
    expect(await driver.ask<any>({ op: "snapshot", db: join(dir, "live.db"), dest: join(dir, "rust/topics.db") })).toEqual({ counts });
    expect(statSync(join(dir, "rust/topics.db")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "rust")).mode & 0o777).toBe(0o700);
    expect(sw.verifyDatabaseFile(join(dir, "rust/topics.db"))).toEqual(counts);
    expect(await driver.ask<any>({ op: "verify", path: join(dir, "bun/topics.db") })).toEqual({ counts });
    writeFileSync(join(dir, "bad.db"), "not a database");
    expect(() => sw.verifyDatabaseFile(join(dir, "bad.db"))).toThrow();
    expect((await driver.ask<any>({ op: "verify", path: join(dir, "bad.db") })).threw).toBeString();
  });
});
