/** @covers SYSTEM-03 */
/** @covers D3F-02 */
import { afterEach, describe, expect, test } from "bun:test";
import { createStatusRouter, _setPtyBridgeHealthSocketForTest } from "./status";
import { setRustFrontState } from "../lib/rust-front";
import { HEALTH_SUBSYSTEMS } from "../../shared/system-health";
import type { AppContext } from "../types";
import { setKeychainRunnerForTests, type KeychainRunResult } from "../../scripts/lib/auth/auth";
import { nativeFileTreeSnapshot, setNativeFileTreeTestOverrides } from "../lib/native-file-tree";

function makeRouter(settings?: string) {
  const ctx = {
    db: { prepare: () => ({ get: () => ({ total: 0, active: 0, value: settings }) }) },
    wsClients: new Set(),
    activeStreams: new Map(),
    STATE_DIR: "/tmp/topics-health-test",
    json: (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }),
  } as unknown as AppContext;
  return createStatusRouter(ctx);
}

afterEach(() => {
  _setPtyBridgeHealthSocketForTest(null);
  setNativeFileTreeTestOverrides(null);
});

describe("GET /api/system/health", () => {
  test("returns every subsystem and reports an actionable PTY failure", async () => {
    _setPtyBridgeHealthSocketForTest("/tmp/topics-health-missing-pty.sock");
    const router = makeRouter();
    const response = await router(new Request("http://topics/api/system/health"), new URL("http://topics/api/system/health"), "/api/system/health", "GET");
    const body = await response!.json() as { subsystems: Array<{ id: string; state: string; reason: string; params?: Record<string, string | number> }> };
    expect(body.subsystems.map(({ id }) => id)).toEqual(HEALTH_SUBSYSTEMS.map(({ id }) => id).filter((id) => id !== "rust-front"));
    expect(body.subsystems.find(({ id }) => id === "pty-bridge")).toMatchObject({
      state: "error",
      reason: "socket-missing",
      params: { path: "/tmp/topics-health-missing-pty.sock" },
    });
  });

  test("lists the Rust front only with its switch on, in error when it is not up", async () => {
    const rows = async (settings?: string) => {
      const response = await makeRouter(settings)(new Request("http://topics/api/system/health"), new URL("http://topics/api/system/health"), "/api/system/health", "GET");
      return ((await response!.json()) as { subsystems: Array<{ id: string; state: string; reason: string }> }).subsystems;
    };
    const today = ["server", "pty-bridge", "ai-bridge", "browser-engines", "relay", "watcher", "claude-cli", "database"];
    const oldFlag = process.env.TOPICS_RUST_FRONT;
    delete process.env.TOPICS_RUST_FRONT;
    try {
      setRustFrontState("gaveUp");
      for (const off of [undefined, `{"rustFrontEnabled":false}`]) expect((await rows(off)).map((s) => s.id)).toEqual(today);
      const on = `{"rustFrontEnabled":true}`;
      expect((await rows(on)).find((s) => s.id === "rust-front")).toMatchObject({ state: "error", reason: "front-down" });
      setRustFrontState("notBuilt");
      expect((await rows(on)).find((s) => s.id === "rust-front")).toMatchObject({ state: "error", reason: "front-not-built" });
      setRustFrontState("serving");
      expect((await rows(on)).find((s) => s.id === "rust-front")).toMatchObject({ state: "ok", reason: "front-running" });
    } finally {
      setRustFrontState("off");
      if (oldFlag !== undefined) process.env.TOPICS_RUST_FRONT = oldFlag;
    }
  });

  test.skipIf(process.platform !== "darwin")("reads the Claude login cache twice without invoking security twice", async () => {
    const oldFlag = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
    let calls = 0;
    const fakeSecurity = (_cmd: string, args: string[]): KeychainRunResult => {
      calls++;
      expect(args).not.toContain("-w");
      return { status: 0, stdout: '"acct"<blob>="test-user"', stderr: "" };
    };
    process.env.TOPICS_CREDENTIALS_KEYCHAIN = "1";
    setKeychainRunnerForTests(fakeSecurity);
    try {
      const router = makeRouter();
      const read = () => router(new Request("http://topics/api/system/health"), new URL("http://topics/api/system/health"), "/api/system/health", "GET");
      await read();
      await read();
      expect(calls).toBe(1);
    } finally {
      setKeychainRunnerForTests(null);
      if (oldFlag === undefined) delete process.env.TOPICS_CREDENTIALS_KEYCHAIN;
      else process.env.TOPICS_CREDENTIALS_KEYCHAIN = oldFlag;
    }
  }, 30_000); // a loaded machine can take well over the 5 s default to answer two health reads
});

describe("GET /api/system/status", () => {
  test("includes native file-tree state and counters", async () => {
    setNativeFileTreeTestOverrides({ enabled: false, module: null });
    const router = makeRouter();
    const response = await router(new Request("http://topics/api/system/status"), new URL("http://topics/api/system/status"), "/api/system/status", "GET");
    const body = await response!.json() as { nativeFileTree: ReturnType<typeof nativeFileTreeSnapshot> };
    expect(body.nativeFileTree).toMatchObject({ loaded: false, enabled: false, calls: 0, fallbacks: 0, lastError: null });
  });
});

describe("GET /api/version", () => {
  test("carries the free RAM in MB, which a primary turns into seats", async () => {
    const router = makeRouter();
    const response = await router(new Request("http://topics/api/version"), new URL("http://topics/api/version"), "/api/version", "GET");
    const body = (await response!.json()) as { freeMemoryMb?: number; worktreeStandard: number };
    // Absent on a platform with no reliable figure; never the raw os.freemem(), which reads ~0 on macOS.
    if (process.platform === "linux") expect(body.freeMemoryMb).toBeGreaterThan(0);
    if (body.freeMemoryMb !== undefined) expect(Number.isInteger(body.freeMemoryMb)).toBe(true);
    expect(body.worktreeStandard).toBe(1);
  });
});
