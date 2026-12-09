/**
 * A project whose window is not mounted still follows the server.
 *
 * The sidebar lists a project when its tab record in localStorage holds a tab
 * (`readProjectPaneEntries`). That record was refreshed from the server only
 * while the project window was mounted, so two devices disagreed for good on
 * a project neither reopened: on 09/12 the phone listed «Japan» (a browser tab
 * inside `Pictures/Japan`, also on the server) and the desktop did not (its
 * record was an empty leftover).
 *
 * @covers TAB-SYNC-01, LAYOUT-02
 */
import { describe, test, expect, beforeEach, afterAll } from "bun:test";

type StorageArea = Record<string, string>;
function installFakeWindow(): void {
  const store: StorageArea = Object.create(null);
  const storageApi = {
    getItem: (k: string) => (k in store ? store[k] : null),
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
  };
  (globalThis as unknown as { window: unknown }).window = {
    localStorage: storageApi,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as unknown as { localStorage: unknown }).localStorage = storageApi;
  (globalThis as unknown as { document: unknown }).document = { visibilityState: "visible" };
}
// Leave no DOM globals behind for later files of the same bun process.
function uninstallFakeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window;
  delete (globalThis as unknown as { localStorage?: unknown }).localStorage;
  delete (globalThis as unknown as { document?: unknown }).document;
}

installFakeWindow();
afterAll(uninstallFakeWindow);

const mod = await import("./projectLayoutSync");
const { projectPanesLocalKey, subscribeProjectPanes, __resetProjectSyncForTests } = mod;
const { dispatchFrame } = await import("../../../lib/wsFrameBus");

const JAPAN = "/Users/someone/Pictures/Japan";
const KEY = projectPanesLocalKey(JAPAN);
const serverRecord = {
  nonChatPanes: [{ id: "browser:term-1", type: "browser", title: "Darkroom", url: "https://macbook:3737/p/japan" }],
  openChatTopicIds: [],
};

beforeEach(() => {
  __resetProjectSyncForTests();
  localStorage.clear();
});

describe("tab record of a project that is not open on this device", () => {
  test("the socket's ui-state:init overwrites the stale empty local record", () => {
    localStorage.setItem(KEY, JSON.stringify({ nonChatPanes: [], openChatTopicIds: [] }));
    dispatchFrame({ type: "ui-state:init", data: { [KEY]: serverRecord }, meta: { [KEY]: { server_seq: 7 } } });
    const local = JSON.parse(localStorage.getItem(KEY) ?? "null");
    expect(local.nonChatPanes.map((p: { id: string }) => p.id)).toEqual(["browser:term-1"]);
  });

  test("a live ui-state:updated from another device lands too, and tells the sidebar", () => {
    let told = 0;
    const stop = subscribeProjectPanes(() => { told++; });
    dispatchFrame({ type: "ui-state:updated", key: KEY, value: serverRecord, server_seq: 3, sourceClientId: "other-device" });
    stop();
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null").nonChatPanes).toHaveLength(1);
    expect(told).toBe(1);
  });

  test("device-local focus survives only while its chat is still open", () => {
    localStorage.setItem(KEY, JSON.stringify({ nonChatPanes: [], openChatTopicIds: ["a"], activeChatTopicId: "a" }));
    dispatchFrame({ type: "ui-state:init", data: { [KEY]: { nonChatPanes: [], openChatTopicIds: ["a", "b"] } }, meta: { [KEY]: { server_seq: 2 } } });
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null").activeChatTopicId).toBe("a");
    dispatchFrame({ type: "ui-state:init", data: { [KEY]: { nonChatPanes: [], openChatTopicIds: ["b"] } }, meta: { [KEY]: { server_seq: 3 } } });
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null").activeChatTopicId).toBeUndefined();
  });

  test("an older frame does not roll the record back", () => {
    dispatchFrame({ type: "ui-state:init", data: { [KEY]: serverRecord }, meta: { [KEY]: { server_seq: 9 } } });
    dispatchFrame({ type: "ui-state:updated", key: KEY, value: { nonChatPanes: [], openChatTopicIds: [] }, server_seq: 4, sourceClientId: "x" });
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null").nonChatPanes).toHaveLength(1);
  });
});
