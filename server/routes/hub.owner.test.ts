/**
 * The hub's `project-settings` holds the weekly caps: the same cap as the
 * brake's answers, through another door, and with no end of week. Writing it
 * belongs to the person. The upstream is a fake: nothing reaches a real hub.
 *
 * @covers HUBBR-16
 * @covers USAGE-33
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { createHubRouter } from "./hub";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PATH = "/api/hub/project-settings";
let forwarded: string[] = [];

function router(role: "owner" | "guest" = "owner") {
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    forwarded.push(new TextDecoder().decode(init?.body as ArrayBuffer));
    return json({ ok: true });
  }) as unknown as typeof fetch;
  const ctx = { json, db: new Database(":memory:"), requestIdentity: () => ({ role, deviceId: null }) };
  return createHubRouter(ctx as never, { fetchImpl, hubBase: () => "http://hub.test", switchboardBase: () => "http://switchboard.test" });
}

async function write(opts: Parameters<typeof personRequest>[2], { path = PATH, role = "owner" as "owner" | "guest", body = { name: "zenocms", budgetPct: 90 } as object } = {}) {
  const req = await personRequest("POST", path, { ...opts, body });
  const url = new URL(req.url);
  return (await router(role)(req, url, url.pathname, "POST"))!;
}

const savedRequire = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
beforeEach(() => {
  forwarded = [];
  delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  clearTestKey();
});
afterEach(() => {
  if (savedRequire === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = savedRequire;
  setRootAnchorForTests(undefined);
  clearTestKey();
});

describe("POST /api/hub/project-settings", () => {
  const callers: [string, "owner" | "guest", Record<string, string>][] = [
    ["a local script with no credential and no interface mark", "owner", {}],
    ["a local agent with its credential", "owner", { "x-agent-token": "t" }],
    ["a local agent that copies the interface mark", "owner", { ...INTERFACE_MARK, "x-agent-token": "t" }],
    ["a guest", "guest", { ...INTERFACE_MARK }],
  ];
  for (const [who, role, headers] of callers) {
    test(`${who} is refused and the hub hears nothing`, async () => {
      for (const path of [PATH, `${PATH}/`, "/api/switchboard/project-settings"]) {
        expect((await write({ headers }, { path, role })).status).toBe(403);
      }
      // The priority moves the default cap too, so it is the same write.
      expect((await write({ headers }, { role, body: { name: "zenocms", priority: "alta" } })).status).toBe(403);
      expect(forwarded).toEqual([]);
    });
  }

  test("with no key registered, also behind the root anchor, the click in the app goes through", async () => {
    for (const anchor of [null, join(topicsHome(), "no-such-anchor.pub")]) {
      setRootAnchorForTests(anchor);
      expect((await write({ headers: { ...INTERFACE_MARK } })).status).toBe(200);
    }
    expect(forwarded.map((b) => JSON.parse(b))).toEqual([{ name: "zenocms", budgetPct: 90 }, { name: "zenocms", budgetPct: 90 }]);
  });

  test("with a key registered the signature decides", async () => {
    const key = await enrollTestKey();
    const unsigned = await write({ headers: { ...INTERFACE_MARK } });
    expect(unsigned.status).toBe(403);
    expect((await unsigned.json() as { code?: string }).code).toBe("person_only");
    expect(forwarded).toEqual([]);
    expect((await write({ headers: { ...INTERFACE_MARK }, key: key.privateKey })).status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  test("the other writes through the bridge are not touched", async () => {
    expect((await write({}, { path: "/api/hub/attesa", body: { kind: "vista" } })).status).toBe(200);
  });
});
