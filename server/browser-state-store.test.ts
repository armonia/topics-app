/**
 * The per-context browser storage state on disk: where it is written, what a
 * cold read gets back, and the last-URL half of the same store.
 * @covers BROWSER-CHAT-01
 */
import { test, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../tests/integration/helpers";
import { existsSync, rmSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import {
  saveStorageState,
  loadStorageState,
  debouncedSaver,
  saveLastUrl,
  loadLastUrl,
  browserStateBaseDir,
  restorableState,
  type BrowserStorageState,
} from "./browser-state-store";

// The module resolves its state from the working directory: without DATA_DIR,
// run from the production checkout, it wrote into the live state. The gate in
// `resolveStateDir` now refuses that, and this file isolates like every other.
const STATE_ROOT = testTmpDir("browser-state-store");
beforeAll(() => setupTestDataDir(`${STATE_ROOT}/data`));
afterAll(() => cleanupTestDataDir(STATE_ROOT));

const TEST_TOPIC = "test-topic-30-01";
/* ASK THE MODULE where it writes; do not recompute it here.
 *
 * This used to be a second copy of the store's own ternary, and the two copies
 * drifted in the only way that matters: they were evaluated at different
 * moments, against a `DATA_DIR` that another test file had changed in between.
 * The store then wrote to one directory while this file cleaned and inspected
 * another, so `saveStorageState` "did not write" and `loadStorageState`
 * returned a fixture from a previous run. Six cases red in CI on 2026-08-21,
 * all of them green here, because the divergence needs the full suite to show
 * up. One source of truth cannot drift. */
const TEST_DIR = () => join(browserStateBaseDir(), TEST_TOPIC);

const FIXTURE_STATE: BrowserStorageState = {
  cookies: [
    { name: "session", value: "abc123", domain: ".example.com", path: "/",
      expires: Date.now() / 1000 + 3600, httpOnly: true, secure: true, sameSite: "Lax" },
  ],
  origins: [
    { origin: "https://example.com", localStorage: [{ name: "key", value: "val" }] },
  ],
};

beforeEach(() => {
  // Clean any leftover test data.
  if (existsSync(TEST_DIR())) rmSync(TEST_DIR(), { recursive: true, force: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR())) rmSync(TEST_DIR(), { recursive: true, force: true });
});

test("saveStorageState writes JSON atomically", async () => {
  await saveStorageState(TEST_TOPIC, FIXTURE_STATE);
  const file = join(TEST_DIR(), "storage.json");
  expect(existsSync(file)).toBe(true);
  const parsed = JSON.parse(readFileSync(file, "utf-8"));
  expect(parsed.cookies[0].name).toBe("session");
  expect(parsed.origins[0].origin).toBe("https://example.com");
});

test("loadStorageState returns null when topic has no saved state", async () => {
  const result = await loadStorageState(TEST_TOPIC);
  expect(result).toBeNull();
});

test("loadStorageState round-trips saved state", async () => {
  await saveStorageState(TEST_TOPIC, FIXTURE_STATE);
  const loaded = await loadStorageState(TEST_TOPIC);
  expect(loaded).not.toBeNull();
  expect(loaded!.cookies[0].value).toBe("abc123");
  expect(loaded!.origins[0].localStorage[0].name).toBe("key");
});

test("round-trips session cookie with expires=-1", async () => {
  // Playwright represents session cookies (no Max-Age, no Expires) with
  // expires === -1. Round-trip must preserve the sentinel value verbatim.
  const sessionState: BrowserStorageState = {
    cookies: [
      { name: "PHPSESSID", value: "xyz", domain: ".example.com", path: "/",
        expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
    ],
    origins: [],
  };
  await saveStorageState(TEST_TOPIC, sessionState);
  const loaded = await loadStorageState(TEST_TOPIC);
  expect(loaded).not.toBeNull();
  expect(loaded!.cookies[0].expires).toBe(-1);
  expect(loaded!.cookies[0].name).toBe("PHPSESSID");
});

test("topicId with unsafe chars is sanitized", async () => {
  const unsafe = "../../etc/passwd";
  await saveStorageState(unsafe, FIXTURE_STATE);
  // Sanitized to "______etc_passwd": the file lands inside the base dir, NOT /etc/.
  const sanitizedDir = join(browserStateBaseDir(), "______etc_passwd");
  expect(existsSync(join(sanitizedDir, "storage.json"))).toBe(true);
  if (existsSync(sanitizedDir)) rmSync(sanitizedDir, { recursive: true, force: true });
});

test("debouncedSaver coalesces rapid triggers into single save", async () => {
  let saveCount = 0;
  const saver = debouncedSaver(TEST_TOPIC, async () => {
    saveCount++;
    return FIXTURE_STATE;
  }, 50);
  saver.trigger();
  saver.trigger();
  saver.trigger();
  expect(saveCount).toBe(0);  // not yet flushed
  await new Promise(r => setTimeout(r, 100));
  expect(saveCount).toBe(1);  // coalesced to a single save
});

test("debouncedSaver.flush() saves immediately", async () => {
  let saveCount = 0;
  const saver = debouncedSaver(TEST_TOPIC, async () => {
    saveCount++;
    return FIXTURE_STATE;
  }, 5000);
  saver.trigger();
  expect(saveCount).toBe(0);
  await saver.flush();
  expect(saveCount).toBe(1);
});

test("debouncedSaver.cancel() prevents save", async () => {
  let saveCount = 0;
  const saver = debouncedSaver(TEST_TOPIC, async () => {
    saveCount++;
    return FIXTURE_STATE;
  }, 50);
  saver.trigger();
  saver.cancel();
  await new Promise(r => setTimeout(r, 100));
  expect(saveCount).toBe(0);
});

// ── Last-URL persistence (context restore after restart/reap) ───────────────

test("saveLastUrl/loadLastUrl round-trip an http(s) url", () => {
  saveLastUrl(TEST_TOPIC, "https://specflow.armonia.io/p/abc");
  expect(loadLastUrl(TEST_TOPIC)).toBe("https://specflow.armonia.io/p/abc");
});

test("saveLastUrl ignores about:blank and non-http schemes", () => {
  saveLastUrl(TEST_TOPIC, "https://example.com/real");
  saveLastUrl(TEST_TOPIC, "about:blank");
  saveLastUrl(TEST_TOPIC, "chrome-error://chromewebdata/");
  saveLastUrl(TEST_TOPIC, "file:///etc/passwd");
  expect(loadLastUrl(TEST_TOPIC)).toBe("https://example.com/real");
});

test("loadLastUrl returns null when nothing persisted or file corrupt", () => {
  expect(loadLastUrl(TEST_TOPIC)).toBeNull();
  saveLastUrl(TEST_TOPIC, "https://example.com");
  writeFileSync(join(TEST_DIR(), "last-url.json"), "not-json");
  expect(loadLastUrl(TEST_TOPIC)).toBeNull();
});

test("storage.json non è leggibile dagli altri account della macchina", async () => {
  // Contiene cookie di sessione IN CHIARO — e da quando esiste il passaggio
  // nativa→condivisa (browser-session-handoff.ts) ci finiscono anche i login
  // della WKWebView del Mac. Il file dei login sotto `_handles` è 0600 da
  // sempre (browser-login-state.ts:117); questo era rimasto al default di
  // umask, cioè leggibile da chiunque abbia un account su questa macchina.
  const { statSync } = await import("fs");
  await saveStorageState(TEST_TOPIC, FIXTURE_STATE);
  const mode = statSync(join(TEST_DIR(), "storage.json")).mode & 0o777;
  expect(mode).toBe(0o600);
});

test("restorableState drops only the IndexedDB records that cannot be replayed", () => {
  const stores = [
    // Out-of-line keys: the record that lost its key goes.
    { name: "out", autoIncrement: false, records: [{ value: "lost key" }, { key: "k", value: null }, { keyEncoded: {}, valueEncoded: {} }] },
    // A key generator or an in-line key makes a missing `key` normal; a lost value does not.
    { name: "auto", autoIncrement: true, records: [{ value: "v" }, { key: 1 }] },
    { name: "inline", autoIncrement: false, keyPath: "id", records: [{ value: { id: 0 } }] },
    { name: "compound", autoIncrement: false, keyPathArray: ["a", "b"], records: [{ value: { a: 1, b: 2 } }] },
  ];
  const state = { cookies: [], origins: [{ origin: "https://a.test", localStorage: [], indexedDB: [{ name: "db", version: 1, stores }] }] };

  const result = restorableState(state as unknown as BrowserStorageState) as unknown as typeof state;

  expect(result.origins[0]!.indexedDB[0]!.stores.map((s) => s.records.length)).toEqual([2, 1, 1, 1]);
  expect(restorableState(null)).toBeNull();
  expect(restorableState(FIXTURE_STATE)).toEqual(FIXTURE_STATE);
});
