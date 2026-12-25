/**
 * A saved IndexedDB with out-of-line keys must not keep a browser pane from
 * opening. Playwright 1.60 loses falsy keys and values (`0`, `""`, `false`,
 * `null`) when it captures IndexedDB, and restoring such a record failed the
 * whole context: "The object store uses out-of-line keys and has no key
 * generator" (card 46ca9344).
 *
 * Heavy lane (`bun run test:heavy`): it starts a real Chromium.
 * @covers BROWSER-CHAT-01
 */
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { chromium, type Browser, type Page } from "playwright-core";
import { cleanupTestDataDir, setupTestDataDir, testTmpDir } from "../tests/integration/helpers";
import { createBrowserService } from "./browser-service";
import { saveStorageState, type BrowserStorageState } from "./browser-state-store";

const describeHeavy = process.env.TOPICS_HEAVY_TESTS === "1" ? describe : describe.skip;
const ORIGIN = "https://idb.test";

async function openOrigin(browser: Browser, storageState?: BrowserStorageState): Promise<Page> {
  const context = await browser.newContext(storageState ? { storageState } : {});
  // The origin does not exist: every request is answered here.
  await context.route("**/*", (route) => route.fulfill({ body: "<html></html>", contentType: "text/html" }));
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/`);
  return page;
}

describeHeavy("IndexedDB with out-of-line keys survives a saved session", () => {
  const STATE_ROOT = testTmpDir("browser-idb-restore");
  let browser: Browser;

  beforeAll(async () => {
    setupTestDataDir(`${STATE_ROOT}/data`);
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  });
  afterAll(async () => {
    await browser?.close();
    cleanupTestDataDir(STATE_ROOT);
  });

  test("falsy keys and values round-trip through storageState", async () => {
    const page = await openOrigin(browser);
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("db", 1);
      open.onupgradeneeded = () => { open.result.createObjectStore("s"); };
      open.onsuccess = () => {
        const tx = open.result.transaction("s", "readwrite");
        const store = tx.objectStore("s");
        store.put("zero", 0);
        store.put("empty", "");
        store.put(0, "number");
        store.put(false, "boolean");
        store.put(null, "null");
        tx.oncomplete = () => { open.result.close(); resolve(); }; // allow-non-english: IndexedDB event name
        tx.onerror = () => reject(tx.error);
      };
    }));
    const state = await page.context().storageState({ indexedDB: true });

    const restored = await openOrigin(browser, state);
    const entries = await restored.evaluate(() => new Promise<unknown[]>((resolve, reject) => {
      const open = indexedDB.open("db");
      open.onsuccess = () => {
        const store = open.result.transaction("s").objectStore("s");
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () => resolve(keys.result.map((key, i) => [key, values.result[i]]));
        values.onerror = () => reject(values.error);
      };
    }));
    expect(entries).toEqual([[0, "zero"], ["", "empty"], ["boolean", false], ["null", null], ["number", 0]]);
  }, 30_000);

  test("a state already saved without its key still opens the pane", async () => {
    // What the unpatched capture wrote to disk for a record under key 0.
    const state: BrowserStorageState = {
      cookies: [{ name: "session", value: "abc", domain: "idb.test", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" }],
      origins: [{
        origin: ORIGIN,
        localStorage: [],
        indexedDB: [{
          name: "db",
          version: 1,
          stores: [{ name: "s", autoIncrement: false, indexes: [], records: [{ value: "lost key" }, { key: "kept", value: "ok" }] }],
        }],
      }],
    } as unknown as BrowserStorageState;
    const id = "idb-out-of-line";
    await saveStorageState(id, state);
    const service = await createBrowserService();
    try {
      await service.createContext(id);
      const saved = await service.siteDataRecords(id);
      expect(saved.records.map((r) => r.displayName)).toContain("idb.test");
    } finally {
      await service.destroyContext(id);
      await service.close();
    }
  }, 60_000);
});
