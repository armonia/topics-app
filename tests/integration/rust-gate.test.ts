/**
 * The access gate running in the Rust front. The contract already judges its
 * answers; this says WHO decided, that what the gate has to write is written by
 * Bun, and that the private channel cannot be used through the front.
 *
 * Runs only with `TOPICS_RUST_FRONT_BIN` pointing at a built `server-rs`, on a
 * machine with a LAN address: from loopback every caller is this computer.
 *
 * @covers RUSTSRV-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lanAddress, startTarget, type Target } from "../contract/target";

const BIN = process.env.TOPICS_RUST_FRONT_BIN;
const json = { "content-type": "application/json" };

async function start(command: string[], env: Record<string, string>): Promise<Target> {
  const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
  process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(command);
  try {
    return await startTarget({ env });
  } finally {
    if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
    else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  }
}

async function pair(target: Target): Promise<string> {
  const asked = (await (await fetch(`${target.lanBase}/api/auth/pair/request`, { method: "POST" })).json()) as { requestId: string; claim: string };
  await fetch(`${target.base}/api/auth/pair/approve`, { method: "POST", headers: json, body: JSON.stringify({ requestId: asked.requestId }) });
  const status = await fetch(`${target.lanBase}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
  return status.headers.getSetCookie()[0]!.split(";")[0]!;
}

const arrangements = [
  { name: "the front on its own", command: () => [BIN!], env: () => ({ TOPICS_RUST_GATE: "1" }) },
  { name: "the front started by Bun", command: () => ["bun", "--no-env-file", "server.ts"], env: () => ({ TOPICS_RUST_FRONT: "1", TOPICS_RUST_GATE: "1", TOPICS_RUST_FRONT_BIN: BIN! }) },
];

for (const arrangement of arrangements) {
  describe.skipIf(!BIN || !lanAddress() || process.platform === "win32")(`the gate in Rust, ${arrangement.name}`, () => {
    let target: Target;
    beforeAll(async () => { target = await start(arrangement.command(), arrangement.env()); }, 120_000);
    afterAll(async () => { await target?.stop(); }, 60_000);

    test("refuses a stranger by itself: Bun never sees the request", async () => {
      const res = await fetch(`${target.lanBase}/api/topics?stranger`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "device not paired", code: "device_not_paired" });
      expect(target.log()).toContain("the access gate runs here");
      expect(target.log()).toContain("[front] refused GET /api/topics: 401");
      expect(target.log()).not.toContain("[HTTP] ✗ GET /api/topics");
    });

    test("does not believe a verdict the caller wrote", async () => {
      const forged = JSON.stringify({ method: "GET", path: "/api/topics", db: `${target.dataDir}/topics.db`, identity: { role: "owner", deviceId: null, principal: null }, refusal: null, touch: null, markNode: null });
      const res = await fetch(`${target.lanBase}/api/topics`, { headers: { "x-topics-front-gate": forged, "x-topics-front": "guess" } });
      expect(res.status).toBe(401);
    });

    test("answers none of the front's own questions to a caller", async () => {
      for (const path of ["/__front/ping", "/__front/gate", "/api/topics?x=/__front/gate", "/api/topics?x=/__front/ping"]) {
        for (const base of [target.base, target.lanBase!]) {
          const body = await (await fetch(base + path)).text();
          expect(body, path).not.toContain("front-pid");
          expect(body, path).not.toContain("stateFile");
        }
      }
    });

    test("lets the daemon token in from the LAN", async () => {
      expect((await fetch(`${target.lanBase}/api/topics`, { headers: { authorization: `Bearer ${target.daemonToken()}` } })).status).toBe(200);
      expect((await fetch(`${target.lanBase}/api/topics`, { headers: { authorization: `Bearer ${"0".repeat(64)}` } })).status).toBe(401);
    });

    test("hands Bun what has to be written: a credential turned node stays one", async () => {
      const cookie = await pair(target);
      expect((await fetch(`${target.lanBase}/api/topics`, { headers: { cookie } })).status).toBe(200);
      await (await fetch(`${target.lanBase}/api/nodes/runs/x`, { headers: { cookie, "user-agent": "Topics/9.9.9 (primary)" } })).body?.cancel();
      expect(await (await fetch(`${target.lanBase}/api/topics`, { headers: { cookie } })).json()).toMatchObject({ code: "node_scope" });
      expect(target.log()).toContain("it is a node credential from now on");
      expect(target.log()).not.toContain("gate verdict not used");
    });
  });
}
