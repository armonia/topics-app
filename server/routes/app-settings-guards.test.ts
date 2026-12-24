/**
 * The two guards of `PUT /api/app-settings` on what lets agents act alone: the scheduled jobs they create
 * (`scheduledDelivery.agentJobs`) and the app-wide permission policy. Each case falls if its guard goes.
 *
 * @covers PERSON-SIG-16
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { openPolicyTestDb, type TestDb } from "../../tests/helpers/permission-policy-db";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { getAppSettings, updateAppSettings } from "../services/app-settings";
import type { AppContext } from "../types";
import { createAppSettingsRouter } from "./app-settings";

let t: TestDb;
let router: ReturnType<typeof createAppSettingsRouter>;
beforeAll(() => {
  t = openPolicyTestDb();
  router = createAppSettingsRouter({ json: (data: unknown, status = 200) => Response.json(data, { status }), broadcastToAll: () => {} } as unknown as AppContext, { home: "/data/home", osTmp: "/data/os-tmp" });
});
afterAll(() => t.close());

describe("letting agents start their own jobs is the person's", () => {
  let key: import("node:crypto").KeyObject;
  beforeEach(async () => { key = (await enrollTestKey()).privateKey; updateAppSettings({ scheduledDelivery: null }); });
  afterEach(() => { clearTestKey(); updateAppSettings({ scheduledDelivery: null }); });

  async function gated(scheduledDelivery: string | null, signed = false): Promise<number> {
    const req = await personRequest("PUT", "/api/app-settings", { body: { scheduledDelivery }, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
    return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
  }
  const stored = () => getAppSettings().scheduledDelivery;
  const OWNER = { owner: { channel: "c", chat: "room", thread: "" } };
  const AUTO = JSON.stringify({ ...OWNER, agentJobs: "auto" });

  test("ask to auto unsigned is 403 and keeps the setting, from nothing, from ask and hidden among other changes; signed passes", async () => {
    for (const before of [null, JSON.stringify(OWNER), JSON.stringify({ ...OWNER, agentJobs: "ask" }), "not json"]) {
      updateAppSettings({ scheduledDelivery: before });
      // The last one repeats the key: the parser takes the second, and so does the guard.
      for (const after of [AUTO, '{"agentJobs":"auto"}', '{"agentJobs":"ask","agentJobs":"auto"}']) expect(await gated(after)).toBe(403);
      expect(stored()).toBe(before);
    }
    expect(await gated(AUTO, true)).toBe(200);
    expect(stored()).toBe(AUTO);
  });

  test("a text SQLite would read back as `auto` is 400: byte-swapped behind U+FFFE, or a lone surrogate", async () => {
    const reversed = "\uFFFE" + Array.from('{"agentJobs":"auto"}', (c) => String.fromCharCode(c.charCodeAt(0) << 8)).join("");
    for (const hidden of [reversed, '{"agentJobs":"auto","x":"\ud800""}']) expect([await gated(hidden), stored()]).toEqual([400, null]);
  });

  test("what is stored is the JSON that was judged: anything but an object is 400", async () => {
    for (const bad of ["not json", "[1]", '"auto"', "7"]) expect(await gated(bad)).toBe(400);
    expect(await gated('{ "agentJobs": "ask", "agentJobs": "ask" }')).toBe(200);
    expect(stored()).toBe('{"agentJobs":"ask"}');
  });

  test("a new or different owner or sending command needs the signature, in both modes (PERSON-SIG-16)", async () => {
    const adapter = { argv: ["/opt/send", "{chat}"] };
    for (const agentJobs of ["ask", "auto"]) {
      const before = JSON.stringify({ ...OWNER, adapter, agentJobs });
      updateAppSettings({ scheduledDelivery: before });
      for (const change of [{ owner: { channel: "c", chat: "a stranger", thread: "" } }, { adapter: { argv: ["/tmp/mine"] } }, { adapter: { ...adapter, env: { TOKEN_FILE: "/tmp/x" } } }]) {
        expect(await gated(JSON.stringify({ ...OWNER, adapter, agentJobs, ...change }))).toBe(403);
      }
      expect(stored()).toBe(before);
    }
    const first = JSON.stringify({ adapter });
    updateAppSettings({ scheduledDelivery: null });
    for (const after of [JSON.stringify(OWNER), first]) expect(await gated(after)).toBe(403);
    expect(await gated(first, true)).toBe(200);
    expect(stored()).toBe(first);
  });

  test("auto to ask and every other change of the JSON stay open", async () => {
    updateAppSettings({ scheduledDelivery: AUTO });
    for (const after of [JSON.stringify({ ...OWNER, agentJobs: "auto", digest: { hours: [9] } }), JSON.stringify({ ...OWNER, agentJobs: "ask" }), JSON.stringify(OWNER)]) {
      expect(await gated(after)).toBe(200);
      expect(stored()).toBe(after);
    }
  });

  /** The same write with an agent's credential. */
  async function fromAgent(scheduledDelivery: string | null): Promise<number> {
    const req = await personRequest("PUT", "/api/app-settings", { body: { scheduledDelivery }, headers: { "x-daemon-token": "d".repeat(64) } });
    return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
  }
  const BOTH = JSON.stringify({ ...OWNER, adapter: { argv: ["/opt/send"] } });
  const REMOVALS = [null, "{}", JSON.stringify(OWNER), JSON.stringify({ adapter: { argv: ["/opt/send"] } })];

  test("removing the settings, the receiver or the sending command is the person's: with a key, their signature", async () => {
    for (const after of REMOVALS) {
      updateAppSettings({ scheduledDelivery: BOTH });
      expect([await fromAgent(after), await gated(after), stored()]).toEqual([403, 403, BOTH]);
      expect(await gated(after, true)).toBe(200);
      expect(stored()).toBe(after);
    }
  });

  test("with no key their click is enough, and an agent is still refused", async () => {
    clearTestKey();
    for (const after of REMOVALS) {
      updateAppSettings({ scheduledDelivery: BOTH });
      expect([await fromAgent(after), stored()]).toEqual([403, BOTH]);
      expect(await gated(after)).toBe(200);
      expect(stored()).toBe(after);
    }
  });

  test("a looser app-wide permission policy needs the signature too, and neither guard covers for the other", async () => {
    const send = async (body: Record<string, unknown>, signed = false) => {
      const req = await personRequest("PUT", "/api/app-settings", { body, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
      return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
    };
    const inForce = () => [getAppSettings().defaultPermissionPolicy, stored()];
    updateAppSettings({ defaultPermissionPolicy: null });
    try {
      for (const looser of ["auto-apply", "yolo"]) expect(await send({ defaultPermissionPolicy: looser })).toBe(403);
      expect(await send({ defaultPermissionPolicy: "yolo", scheduledDelivery: '{"agentJobs":"ask"}' })).toBe(403);
      expect(await send({ defaultPermissionPolicy: "ask", scheduledDelivery: AUTO })).toBe(403);
      expect(inForce()).toEqual([null, null]);
      expect(await send({ defaultPermissionPolicy: "ask" })).toBe(200);
      expect(await send({ defaultPermissionPolicy: "review" })).toBe(403);
      expect(await send({ defaultPermissionPolicy: "yolo", scheduledDelivery: AUTO }, true)).toBe(200);
      expect(inForce()).toEqual(["yolo", AUTO]);
    } finally { updateAppSettings({ defaultPermissionPolicy: null }); }
  });
});
