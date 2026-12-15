/**
 * MACHINE-26 (track T22): the pieces under the primary lease, alone. The
 * S3-compatible store (SigV4, conditional writes, parsing), the local clocks
 * the lease counts its elapsed time on, and the settings that turn it on. The
 * scenarios live in `primary-lease.test.ts`.
 *
 * @covers MACHINE-26
 */
import { describe, expect, test } from "bun:test";
import { clocksFor, systemClocks } from "./primary-lease-clocks";
import { createPrimaryLeaseFromEnv, type LeaseAlarm } from "./primary-lease";
import { createS3LeaseStore, leaseConfigFromEnv, parseLeaseObject, signS3Request } from "./primary-lease-store";

/** Linux `clock_gettime` id, written here as the kernel defines it, not imported: the module's constant is under test. */
const CLOCK_BOOTTIME = 7;

describe("S3 store", () => {
  test("SigV4 matches the AWS documented GET Object example", () => {
    const headers = signS3Request({
      method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9" }, body: "",
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" }, // allow-secret: the public example key of the AWS SigV4 documentation
      region: "us-east-1", now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41", // allow-secret: the public example key of the AWS SigV4 documentation
    );
  });

  test("reads the ETag, writes only with a condition, maps 404 and 412", async () => {
    const calls: Array<{ method: string; headers: Record<string, string> }> = [];
    let answer = new Response("", { status: 404 });
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      calls.push({ method: init.method!, headers: init.headers as Record<string, string> });
      return answer;
    }) as unknown as typeof fetch;
    const store = createS3LeaseStore(
      { endpoint: "https://s3.example", bucket: "b", key: "k.json", region: "auto", credentialsSecret: "c" },
      { credentials: async () => ({ accessKeyId: "a", secretAccessKey: "s" }), fetch: fakeFetch },
    );
    const signal = AbortSignal.timeout(1_000);
    expect(await store.read(signal)).toEqual({ kind: "missing" });
    answer = new Response(JSON.stringify({ epoch: 1, machineId: "m", state: "fatto", seq: 2 }), { headers: { etag: '"e1"' } });
    expect(await store.read(signal)).toEqual({ kind: "found", etag: '"e1"', lease: { epoch: 1, machineId: "m", state: "fatto", seq: 2 } });
    answer = new Response("", { status: 412 });
    expect(await store.write({ epoch: 1, machineId: "m", state: "fatto", seq: 3 }, { ifMatch: '"e1"' }, signal)).toEqual({ kind: "conflict" });
    expect(calls.at(-1)!.headers["if-match"]).toBe('"e1"');
    answer = new Response("", { status: 200, headers: { etag: '"e2"' } });
    expect(await store.write({ epoch: 1, machineId: "m", state: "fatto", seq: 0 }, { ifNoneMatch: "*" }, signal)).toEqual({ kind: "written", etag: '"e2"' });
    expect(calls.at(-1)!.headers["if-none-match"]).toBe("*");
    answer = new Response("not json", { headers: { etag: '"e3"' } });
    await expect(store.read(signal)).rejects.toThrow();
  });

  test("an unreadable object is never a free lease", () => {
    expect(parseLeaseObject("{}")).toBeNull();
    expect(parseLeaseObject(JSON.stringify({ epoch: 1, machineId: "m", state: "other", seq: 0 }))).toBeNull();
  });
});

describe("clocks", () => {
  test("Linux reads CLOCK_BOOTTIME, macOS mach_continuous_time, Windows has none", () => {
    const asked: number[] = [];
    const linux = clocksFor("linux", { clockGettimeNs: (id) => { asked.push(id); return 2e9; } }, () => 0)!;
    expect(linux.suspendAwareMs()).toBe(2_000);
    expect(asked).toEqual([CLOCK_BOOTTIME]);
    const mac = clocksFor("darwin", { machContinuousTicks: () => 24_000_000, machNsPerTick: 125 / 3 }, () => 0)!;
    expect(mac.suspendAwareMs()).toBeCloseTo(1_000, 6);
    expect(clocksFor("win32", {}, () => 0)).toBeNull();
  });

  test("the real clock of this machine advances with time", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const clocks = systemClocks()!;
    expect(clocks).not.toBeNull();
    const a = clocks.suspendAwareMs();
    await Bun.sleep(20);
    const d = clocks.suspendAwareMs() - a;
    expect(d).toBeGreaterThanOrEqual(15);
    expect(d).toBeLessThan(2_000);
  });
});

describe("settings: with no lease setting the server is unchanged", () => {
  test("off, broken, on", () => {
    expect(leaseConfigFromEnv({})).toEqual({ kind: "off" });
    expect(leaseConfigFromEnv({ TOPICS_PRIMARY_LEASE_BUCKET: "b" }).kind).toBe("broken");
    expect(leaseConfigFromEnv({ TOPICS_PRIMARY_LEASE_ENDPOINT: "http://x", TOPICS_PRIMARY_LEASE_BUCKET: "b", TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET: "c" }).kind).toBe("broken");
    expect(leaseConfigFromEnv({ TOPICS_PRIMARY_LEASE_ENDPOINT: "https://s3.example/", TOPICS_PRIMARY_LEASE_BUCKET: "b", TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET: "c" })).toEqual({
      kind: "on", settings: { endpoint: "https://s3.example", bucket: "b", key: "primary-lease.json", region: "auto", credentialsSecret: "c" },
    });
  });

  test("no setting: no lease at all; Windows: a lease that never reads the store", async () => {
    let secretsRead = 0;
    const readSecret = async () => { secretsRead += 1; return null; };
    expect(createPrimaryLeaseFromEnv({ machineId: "m", readSecret, env: {} })).toBeNull();
    const env = { TOPICS_PRIMARY_LEASE_ENDPOINT: "https://s3.example", TOPICS_PRIMARY_LEASE_BUCKET: "b", TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET: "c" };
    const alarms: LeaseAlarm[] = [];
    const win = createPrimaryLeaseFromEnv({ machineId: "pc", readSecret, env, platform: "win32", onAlarm: (a) => alarms.push(a) })!;
    await win.tick();
    expect(win.isPrimary()).toBe(false);
    expect(secretsRead).toBe(0);
    expect(alarms.map((a) => a.kind)).toEqual(["no_clock"]);
  });
});
