/**
 * What stays the person's with `agentJobs` at `auto`: a delivery to anyone but the owner, how many jobs agents
 * may have on, what the person switched off, and who a job says it is from. The real route and the real engine
 * (`tests/helpers/scheduled-job-harness.ts`).
 *
 * @covers PERSON-SIG-16
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { INTERFACE_MARK } from "../lib/person-signature-test-support";
import { mintSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { AGENT_JOBS_ON_LIMIT } from "../schedule/jobs-service";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { commandJob, openJobsHarness, type JobsHarness } from "../../tests/helpers/scheduled-job-harness";

let h: JobsHarness;
beforeAll(async () => { h = await openJobsHarness("scheduled-job-approvals-"); });
afterAll(() => h.close());
beforeEach(() => h.build());

const signed = { signed: true };
const person = { headers: INTERFACE_MARK };
const job = (extra: Record<string, unknown> = {}) => ({ ...commandJob("auto-apply", ["echo", "hi"]), ...extra });
const STRANGER = { channel: "mail", chat: "someone@else.test" };
const OWNER = { to: "owner" };
const row = (id: string) => h.db.query("SELECT enabled, awaiting_owner, created_by, switched_off_by, deliver_json FROM scheduled_jobs WHERE id = ?").get(id) as
  { enabled: number; awaiting_owner: number; created_by: string; switched_off_by: string | null; deliver_json: string | null };

describe("PERSON-SIG-16 a delivery to anyone but the owner waits for the person", () => {
  test("creation: born off and told, while the owner's own delivery starts", async () => {
    for (const deliver of [STRANGER, { chat: "someone" }, {}]) {
      const out = await h.call("POST", "", job({ deliver }));
      expect([out.status, out.enabled, row(out.id).awaiting_owner]).toEqual([201, false, 1]);
      expect(h.told).toContain(out.id);
    }
    expect((await h.call("POST", "", job({ deliver: OWNER }))).enabled).toBe(true);
    expect(h.tickAtNine()).toHaveLength(1);
  });

  test("an agent neither switches it on nor runs it, and the person's signature does", async () => {
    const off = await h.call("POST", "", job({ deliver: STRANGER }));
    for (const [method, path, body] of [["PATCH", `/${off.id}`, { enabled: true }], ["POST", `/${off.id}/run`, {}]] as const) {
      expect(await h.call(method, path, body)).toMatchObject({ status: 403, code: "person_only" });
    }
    expect([row(off.id).enabled, h.runs()]).toEqual([0, []]);
    expect((await h.call("PATCH", `/${off.id}`, { enabled: true }, signed)).enabled).toBe(true);
    expect(h.tickAtNine()).toHaveLength(1);
  });

  test.each([["the owner's", OWNER], ["none", null]] as const)("a signed job (delivery: %s) moved to someone else by an agent is switched off", async (_was, deliver) => {
    const approved = await h.call("POST", "", job({ deliver }), signed);
    expect(await h.call("PATCH", `/${approved.id}`, { deliver: STRANGER }, person)).toMatchObject({ status: 403, code: "person_only" });
    expect(row(approved.id).enabled).toBe(1);
    expect((await h.call("PATCH", `/${approved.id}`, { deliver: STRANGER })).enabled).toBe(false);
    expect(row(approved.id)).toMatchObject({ enabled: 0, awaiting_owner: 1 });
    expect(h.told).toEqual([approved.id]);
    expect(h.tickAtNine()).toEqual([]);
  });

  test("a signed job that delivers elsewhere: an agent's rewrite takes the approval, the same content does not", async () => {
    const approved = await h.call("POST", "", job({ deliver: STRANGER }), signed);
    expect((await h.call("PATCH", `/${approved.id}`, { deliver: STRANGER })).enabled).toBe(true);
    expect((await h.call("PATCH", `/${approved.id}`, { action: { kind: "command", argv: ["echo", "buy now"] } })).enabled).toBe(false);
    expect(h.tickAtNine()).toEqual([]);
  });
});

describe("PERSON-SIG-16 the limit of jobs agents have on", () => {
  test(`no more than ${AGENT_JOBS_ON_LIMIT} are on, the person is told, and theirs do not count`, async () => {
    await h.call("POST", "", job(), signed);
    for (let i = 0; i < AGENT_JOBS_ON_LIMIT - 1; i++) expect((await h.call("POST", "", job())).enabled).toBe(true);
    expect(h.limits).toEqual([]);
    const last = await h.call("POST", "", job());
    expect([last.enabled, h.limits]).toEqual([true, [AGENT_JOBS_ON_LIMIT]]);
    const held = await h.call("POST", "", job());
    expect([held.status, held.enabled, row(held.id).awaiting_owner, h.told]).toEqual([201, false, 1, []]);
    expect((await h.call("PATCH", `/${held.id}`, { enabled: true })).enabled).toBe(false);
    expect(h.limits.length).toBeGreaterThan(1);
    expect(h.tickAtNine()).toHaveLength(AGENT_JOBS_ON_LIMIT + 1);
    expect((await h.call("PATCH", `/${held.id}`, { enabled: true }, signed)).enabled).toBe(true);
    // A place frees up: an agent's job goes on again.
    await h.call("PATCH", `/${last.id}`, { enabled: false });
    expect((await h.call("POST", "", job())).enabled).toBe(true);
  });
});

describe("PERSON-SIG-16 what the person switched off stays off", () => {
  test("an agent neither switches it on nor runs it, even after rewriting it", async () => {
    const made = await h.call("POST", "", job());
    expect((await h.call("PATCH", `/${made.id}`, { enabled: false }, person)).status).toBe(200);
    expect(row(made.id).switched_off_by).toBe("user");
    await h.call("PATCH", `/${made.id}`, { enabled: false });
    await h.call("PATCH", `/${made.id}`, { action: { kind: "command", argv: ["echo", "again"] } });
    for (const [method, path, body] of [["PATCH", `/${made.id}`, { enabled: true }], ["POST", `/${made.id}/run`, {}]] as const) {
      expect(await h.call(method, path, body)).toMatchObject({ status: 403, code: "person_only" });
    }
    expect([row(made.id).enabled, row(made.id).switched_off_by, h.runs()]).toEqual([0, "user", []]);
    expect((await h.call("PATCH", `/${made.id}`, { enabled: true }, signed)).enabled).toBe(true);
    expect(row(made.id).switched_off_by).toBeNull();
  });

  test("an agent switches back on what an agent switched off, and a job created off by the person is theirs", async () => {
    const made = await h.call("POST", "", job());
    await h.call("PATCH", `/${made.id}`, { enabled: false });
    expect(row(made.id).switched_off_by).toStartWith("agent:");
    expect((await h.call("PATCH", `/${made.id}`, { enabled: true })).enabled).toBe(true);
    const off = await h.call("POST", "", job({ enabled: false }), signed);
    expect(await h.call("PATCH", `/${off.id}`, { enabled: true })).toMatchObject({ status: 403, code: "person_only" });
  });
});

describe("PERSON-SIG-16 the author is read off the request", () => {
  test("a declared name is ignored: an agent is an agent, with its chat when the token names it", async () => {
    const anonymous = await h.call("POST", "", job({ createdBy: "user" }));
    expect(row(anonymous.id).created_by).toBe("agent:unidentified");
    const chat = await h.call("POST", "", job({ createdBy: "importer" }), { headers: sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict") });
    expect(row(chat.id).created_by).toBe("agent:topic-strict");
    const mine = await h.call("POST", "", job({ createdBy: "agent:someone" }), signed);
    expect(row(mine.id).created_by).toBe("user");
  });
});
