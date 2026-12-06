/**
 * Cloud seats: no cap of ours (sessions open while the account accepts them), the measurement is
 * information for the cloud row, and a quota refusal lowers the seats until the window reopens.
 * @covers KANBAN-76
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OVERFLOW_MAX_PER_ROUND, overflowMachinesFrom, pickOverflowMachine } from "../../services/dispatch-overflow";
import { CloudApi, setCloudApiBase, type FetchLike } from "./api";
import { createCloudNodeClient } from "./node";
import { createCloudSlotGovernor, isCloudQuotaRefusal, measureCloudSlots, type SlotProbeApi } from "./slots";

beforeAll(() => setCloudApiBase("http://fake.test"));
afterAll(() => setCloudApiBase(null));

/** A fake account that accepts `limit` sessions at once and refuses the next with a 429-like error. */
function fakeAccount(limit: number): SlotProbeApi & { open: Set<string>; stopped: number } {
  let n = 0;
  const open = new Set<string>();
  const fake = {
    open, stopped: 0,
    defaultEnvironmentId: async () => ({ id: "env" }),
    createSession: async () => {
      if (open.size >= limit) throw new Error("429 too many concurrent sessions");
      const id = `s${++n}`; open.add(id); return id;
    },
    stopSession: async (sid: string) => { open.delete(sid); fake.stopped++; },
  };
  return fake;
}

const cloudRow = { id: "cloud", name: "Cloud Claude", baseUrl: "cloud://claude", status: "online", slots: 8 };
const wire = (cloudSlots: number | null) => overflowMachinesFrom({ rows: [cloudRow], isCloud: (u) => u.startsWith("cloud://"), cloudEnabled: true, environmentOk: true, wakeable: false, cloudSlots });

describe("cloud seats", () => {
  test("the measurement is information only: 24 measured, the cloud still has no cap", async () => {
    const account = fakeAccount(24);
    const r = await measureCloudSlots(account, { repo: "o/r" });
    expect(r.accepted).toBe(24);
    expect(account.open.size).toBe(0); // every probe session is stopped
    const governor = createCloudSlotGovernor();
    governor.measured(r.accepted, r.refusal);
    expect(governor.slots()).toBeNull();
    expect(governor.state().measured).toBe(24);
    expect(governor.state().reason).toContain("measured 24");
  });

  test("30 eligible cards, no refusal: all go to the cloud within a few rounds (row at 8 ignored)", () => {
    const machines = wire(createCloudSlotGovernor().slots());
    const opts = { cloudCredit: true, githubOrigin: true, model: null };
    let onCloud = 0;
    let rounds = 0;
    while (onCloud < 30 && rounds < 20) {
      rounds++;
      for (let i = 0; i < OVERFLOW_MAX_PER_ROUND && onCloud < 30; i++) {
        if (pickOverflowMachine(machines, { ...opts, load: () => onCloud })?.id !== "cloud") break;
        onCloud++;
      }
    }
    expect(onCloud).toBe(30);
    expect(rounds).toBe(Math.ceil(30 / OVERFLOW_MAX_PER_ROUND));
  });

  test("a quota refusal lowers the seats to what runs, and the window reopening raises them back", () => {
    let clock = 0;
    const governor = createCloudSlotGovernor({ now: () => clock, holdMs: 1000 });
    governor.measured(24, null);
    governor.quotaRefused(5, "429 usage limit reached");
    expect(governor.slots()).toBe(5);
    expect(governor.state().reason).toContain("quota limit");
    // While lowered, the cloud takes nothing past what runs.
    expect(pickOverflowMachine(wire(governor.slots()), { cloudCredit: true, githubOrigin: true, model: null, load: () => 5 })).toBeNull();
    clock = 1500;
    expect(governor.slots()).toBeNull();
    expect(governor.state().reason).toContain("reopened");
  });

  test("a launch the account refuses for quota: reason cloud_quota, and the governor hook hears it", async () => {
    const f: FetchLike = async (url, init) => {
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/v1/environment_providers") return new Response(JSON.stringify({ environments: [{ environment_id: "e", kind: "anthropic_cloud", state: "active" }] }));
      if (path === "/v1/sessions" && init?.method === "POST") return new Response("usage limit reached", { status: 429 });
      return new Response("?", { status: 404 });
    };
    const api = new CloudApi(async () => ({ accessToken: "t", orgUuid: "o", accountId: "a" }), f);
    const heard: Array<[number, string]> = [];
    const node = createCloudNodeClient({ api, repoPathOfTask: () => null, onQuotaRefusal: (live, why) => heard.push([live, why]) });
    const err = await node.createRun({ body: { originTaskId: "abcdef1234567890", text: "t", description: "", model: "claude-code:sonnet", effort: "low", originUrl: "https://github.com/o/r", baseBranch: "main" } }).catch((e) => e);
    expect(err.reason).toBe("cloud_quota");
    expect(heard.length).toBe(1);
    expect(isCloudQuotaRefusal(heard[0]![1])).toBe(true);
  });
});
