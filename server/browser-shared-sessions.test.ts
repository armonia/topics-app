/**
 * Browser sessions shared per site across topics, gated by the connections
 * registry (card 3f468723, point 3).
 * @covers CONN-04
 */
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { existsSync, rmSync, statSync } from "fs";
import { join } from "path";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../tests/integration/helpers";
import { loadStorageState, saveStorageState, type BrowserStorageState } from "./browser-state-store";
import { newConnection, saveConnections } from "./services/connections-registry";
import type { ConnectionRow } from "../shared/connections";
import {
  allowedSharedSites,
  extractSiteState,
  loadSharedSessions,
  mergeSharedIntoState,
  publishSharedSessions,
  publishSharedSessionsSafe,
  sharedSessionsDir,
  siteOf,
  withSharedSessions,
} from "./browser-shared-sessions";

const STATE_ROOT = testTmpDir("browser-shared-sessions");
beforeAll(() => setupTestDataDir(`${STATE_ROOT}/data`));
afterAll(() => cleanupTestDataDir(STATE_ROOT));
beforeEach(() => {
  if (existsSync(sharedSessionsDir())) rmSync(sharedSessionsDir(), { recursive: true, force: true });
  saveConnections([]);
});

const IN_ONE_DAY = Date.now() / 1000 + 86_400;
const IN_ONE_WEEK = Date.now() / 1000 + 7 * 86_400;

function cookie(name: string, domain: string, value: string, expires = IN_ONE_DAY) {
  return { name, value, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" as const };
}

function row(site: string, status: ConnectionRow["status"]): ConnectionRow {
  return {
    id: `row-${site}`, name: `Session ${site}`, kind: "browser-session",
    checkCommand: ["true"], renewCommand: ["true"], usedBy: "every topic",
    status, expiresAt: null, lastCheckAt: new Date().toISOString(), lastRenewAt: null,
    failedRounds: 0, site,
  };
}

const STATE_A: BrowserStorageState = {
  cookies: [
    cookie("sid", ".app.example.com", "login-a"),
    cookie("track", ".other.test", "private"),
    cookie("dev", "localhost", "dev-only"),
    cookie("lan", "192.168.1.20", "lan-only"),
  ],
  origins: [
    { origin: "https://app.example.com", localStorage: [{ name: "token", value: "t-a" }] },
    { origin: "https://other.test", localStorage: [{ name: "x", value: "y" }] },
  ],
};

test("siteOf keeps the last two labels and refuses IP, localhost and bare hosts", () => {
  expect(siteOf("a.b.example.com")).toBe("example.com");
  expect(siteOf(".Example.COM")).toBe("example.com");
  expect(siteOf("https://app.example.com/path")).toBe("example.com");
  expect(siteOf("localhost")).toBeNull();
  expect(siteOf("dev.localhost")).toBeNull();
  expect(siteOf("printer.local")).toBeNull();
  expect(siteOf("127.0.0.1")).toBeNull();
  expect(siteOf("192.168.1.20")).toBeNull();
  expect(siteOf("::1")).toBeNull();
  expect(siteOf("intranet")).toBeNull();
});

test("extractSiteState takes only the site's cookies and origins", () => {
  const slice = extractSiteState(STATE_A, "example.com");
  expect(slice.cookies.map((c) => c.name)).toEqual(["sid"]);
  expect(slice.origins.map((o) => o.origin)).toEqual(["https://app.example.com"]);
});

test("topic A's valid login reaches topic B; unregistered sites and local hosts do not", async () => {
  // The registry says the login page of example.com opened (valid); other.test
  // is registered but its check failed, so it must stay private.
  saveConnections([row("example.com", "valid"), row("other.test", "expired")]);

  await saveStorageState("topic-a", STATE_A);
  publishSharedSessionsSafe(STATE_A);

  const published = loadSharedSessions();
  expect(published.map((s) => s.site)).toEqual(["example.com"]);
  const file = join(sharedSessionsDir(), "example.com.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);

  // Topic B has never seen the site: starts from nothing.
  expect(await loadStorageState("topic-b")).toBeNull();
  const b = withSharedSessions(await loadStorageState("topic-b"));
  expect(b?.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(["sid=login-a"]);
  expect(b?.origins.map((o) => o.origin)).toEqual(["https://app.example.com"]);
  // Nothing private leaked.
  const leaked = (b?.cookies ?? []).filter((c) => ["track", "dev", "lan"].includes(c.name));
  expect(leaked).toEqual([]);
});

test("only valid or expiring browser-session rows with a shareable site are allowed", () => {
  const allowed = allowedSharedSites([
    row("example.com", "valid"),
    row("soon.test", "expiring"),
    row("down.test", "needs-person"),
    row("never.test", "unknown"),
    row("127.0.0.1", "valid"),
    { ...row("token.test", "valid"), kind: "cli-token" },
  ]);
  expect([...allowed].sort()).toEqual(["example.com", "soon.test"]);
});

test("a site not allowed is never published, even if the state holds it", () => {
  const written = publishSharedSessions(STATE_A, []);
  expect(written).toEqual([]);
  expect(loadSharedSessions()).toEqual([]);
  // Local hosts are refused even when passed as allowed.
  expect(publishSharedSessions(STATE_A, ["localhost", "192.168.1.20"])).toEqual([]);
});

test("the later-expiring cookie wins in both directions", () => {
  const topicFresh: BrowserStorageState = { cookies: [cookie("sid", ".example.com", "fresh", IN_ONE_WEEK)], origins: [] };
  const sharedOld = { cookies: [cookie("sid", "example.com", "old", IN_ONE_DAY)], origins: [] };
  expect(mergeSharedIntoState(topicFresh, [sharedOld]).cookies.map((c) => c.value)).toEqual(["fresh"]);

  const topicOld: BrowserStorageState = { cookies: [cookie("sid", ".example.com", "old", IN_ONE_DAY)], origins: [] };
  const sharedFresh = { cookies: [cookie("sid", ".example.com", "fresh", IN_ONE_WEEK)], origins: [] };
  expect(mergeSharedIntoState(topicOld, [sharedFresh]).cookies.map((c) => c.value)).toEqual(["fresh"]);

  // Publishing an older copy does not roll back a newer published login.
  publishSharedSessions(topicFresh, ["example.com"]);
  publishSharedSessions(topicOld, ["example.com"]);
  expect(loadSharedSessions()[0].cookies.map((c) => c.value)).toEqual(["fresh"]);
});

test("an origin the topic already has keeps its values and gains missing keys", () => {
  const topic: BrowserStorageState = {
    cookies: [],
    origins: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "mine" }] }],
  };
  const merged = mergeSharedIntoState(topic, [{
    cookies: [],
    origins: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "theirs" }, { name: "lang", value: "en" }] }],
  }]);
  expect(merged.origins[0].localStorage).toEqual([{ name: "token", value: "mine" }, { name: "lang", value: "en" }]);
});

test("newConnection keeps the site only on browser-session rows", () => {
  const base = { name: "Session", checkCommand: ["true"], renewCommand: ["true"] };
  expect(newConnection({ ...base, kind: "browser-session", site: " Example.com " })?.site).toBe("example.com");
  expect(newConnection({ ...base, kind: "cli-token", site: "example.com" })?.site).toBeUndefined();
});
