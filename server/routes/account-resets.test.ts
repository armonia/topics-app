/**
 * Quota resets per account, against a fake hub: one account with two resets,
 * one with none left, one whose plan has none. The same cases as the Rust
 * server's (native/server-app/src/wire/system_around/account_resets.rs).
 *
 * @covers HUBBR-23
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { setRootAnchorForTests } from "../lib/person-key-store";
import { clearTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { createHubRouter } from "./hub";
import { readAccountResets } from "./account-resets";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const LATER = 1_900_000_000;
const OVERVIEW = {
  providers: [
    { id: "codex", accounts: [
      { label: "two@example.test", resetCredits: { available: 2, credits: [{ expiresAt: LATER + 100 }, { expiresAt: LATER }] } },
      { label: "zero@example.test", resetCredits: { available: 0, credits: [] } },
    ] },
    { id: "claude", accounts: [{ label: "plain@example.test", resetCredits: null }] },
    { id: "hidden", menuOnly: true, accounts: [{ label: "x", resetCredits: { available: 1 } }] },
  ],
};

let spent: unknown[] = [];
let answer: () => Response | Promise<Response> = () => json({ ok: true });

function router(role: "owner" | "guest" = "owner") {
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/api/overview")) return json(OVERVIEW);
    spent.push(JSON.parse(String(init?.body)));
    return answer();
  }) as unknown as typeof fetch;
  const ctx = { json, db: new Database(":memory:"), requestIdentity: () => ({ role, deviceId: null }) };
  return createHubRouter(ctx as never, { fetchImpl, hubBase: () => "http://hub.test" });
}

async function call(r: ReturnType<typeof router>, method: string, path: string, body?: object, headers: Record<string, string> = { ...INTERFACE_MARK }) {
  const req = await personRequest(method, path, { headers, body });
  const url = new URL(req.url);
  const res = (await r(req, url, url.pathname, method))!;
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const use = (account: string, r = router(), provider = "codex", headers?: Record<string, string>) =>
  call(r, "POST", "/api/account-resets/use", { provider, account }, headers);

const savedRequire = process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
beforeEach(() => {
  spent = [];
  answer = () => json({ ok: true });
  delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  clearTestKey();
});
afterEach(() => {
  if (savedRequire === undefined) delete process.env.TOPICS_REQUIRE_PERSON_SIGNATURE;
  else process.env.TOPICS_REQUIRE_PERSON_SIGNATURE = savedRequire;
  setRootAnchorForTests(undefined);
  clearTestKey();
});

describe("HUBBR-23: quota resets per account", () => {
  test("lists the accounts that have resets at all, with the first expiry", async () => {
    const got = await call(router(), "GET", "/api/account-resets");
    expect(got.status).toBe(200);
    expect(got.body.accounts).toEqual([
      { provider: "codex", account: "two@example.test", available: 2, expiresAt: LATER * 1000 },
      { provider: "codex", account: "zero@example.test", available: 0, expiresAt: null },
    ]);
  });

  test("an answer that is no overview is an error, never an empty list", () => {
    expect(readAccountResets({ ok: false })).toBeNull();
  });

  test("using one reaches the hub once, with the account", async () => {
    expect((await use("two@example.test")).status).toBe(200);
    expect(spent).toEqual([{ provider: "codex", account: "two@example.test" }]);
  });

  test("none left and no resets at all spend nothing", async () => {
    expect((await use("zero@example.test")).body.code).toBe("none");
    expect((await use("plain@example.test", router(), "claude")).body.code).toBe("unsupported");
    expect(spent).toEqual([]);
  });

  test("a second use while the first runs is refused", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    answer = async () => { await held; return json({ ok: true }); };
    const r = router();
    const first = use("two@example.test", r);
    while (spent.length === 0) await Bun.sleep(1);
    expect((await use("two@example.test", r)).body.code).toBe("busy");
    release();
    expect((await first).status).toBe(200);
    expect(spent).toHaveLength(1);
  });

  test("a hub without the command, a refusal and a lost answer are told apart", async () => {
    answer = () => json({ error: "not found" }, 404);
    expect((await use("two@example.test")).body.code).toBe("hub-cannot");
    answer = () => json({ ok: false, error: "too early" });
    expect((await use("two@example.test")).body).toEqual({ code: "failed", error: "too early" });
    answer = () => new Response("<html>", { status: 200 });
    expect((await use("two@example.test")).body.code).toBe("unknown");
    answer = () => { throw new Error("socket closed"); };
    expect((await use("two@example.test")).body.code).toBe("unknown");
  });

  test("only the person spends a reset, and not through the plain bridge", async () => {
    expect((await use("two@example.test", router(), "codex", { "x-agent-token": "t" })).status).toBe(403);
    expect((await use("two@example.test", router("guest"))).status).toBe(403);
    for (const path of ["/api/hub/reset-credits/use", "/api/switchboard/reset-credits/use"]) {
      expect((await call(router(), "POST", path, { provider: "codex", account: "two@example.test" })).status).toBe(403);
    }
    expect(spent).toEqual([]);
  });
});
