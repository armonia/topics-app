import { describe, expect, test } from "bun:test";
/**
 * @covers PHONETEST-01, PHONETEST-03
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BACKEND_NOTES, phoneTest, webkitScript, type PhoneEnv, type RunResult } from "./phone-sim";

function env(platform: NodeJS.Platform, answers: (cmd: string[]) => Partial<RunResult>, webkit = false): { env: PhoneEnv; calls: string[][] } {
  const calls: string[][] = [];
  const dir = mkdtempSync(join(tmpdir(), "phone-"));
  return {
    calls,
    env: {
      platform, mediaDir: join(dir, "m"), stateDir: join(dir, "s"), now: () => 1,
      run: async (cmd) => { calls.push(cmd); return { code: 0, stdout: "", stderr: "", ...answers(cmd) }; },
      spawn: () => 0,
      hasPlaywrightWebkit: async () => webkit,
      playwrightModule: () => "/pw/index.js",
      sleep: async () => {},
      loadPerCore: () => null,
    },
  };
}

const MAC = (cmd: string[]): Partial<RunResult> => {
  const j = cmd.join(" ");
  if (j.includes("list runtimes available -j")) return { stdout: JSON.stringify({ runtimes: [{ identifier: "rt", name: "iOS 26.5", supportedDeviceTypes: [{ identifier: "dt", name: "iPhone 17" }] }] }) };
  if (j.includes("list runtimes")) return { stdout: "iOS 26.5" };
  if (j.includes("list devicetypes")) return { stdout: JSON.stringify({ devicetypes: [{ identifier: "dt", name: "iPhone 17" }] }) };
  if (j.includes("list devices")) return { stdout: JSON.stringify({ devices: { rt: [{ name: "topics-phone-iphone", udid: "U1", state: "Booted" }] } }) };
  return {};
};

describe("phone_test", () => {
  test("macOS picks the iOS simulator, names it, and returns the screenshot", async () => {
    const { env: e, calls } = env("darwin", MAC);
    const out = await phoneTest(e, { action: "open", url: "http://localhost:3000" });
    expect(out).toContain("ios-simulator");
    expect(out).toContain("does not measure fps");
    expect(out).toMatch(/\[media: .*phone-ios-1\.png\]/);
    expect(calls.some((c) => c.join(" ") === "xcrun simctl openurl U1 http://localhost:3000")).toBe(true);
  });

  const OFF = (cmd: string[]): Partial<RunResult> =>
    cmd.join(" ").includes("list devices -j") ? { stdout: JSON.stringify({ devices: { rt: [{ name: "topics-phone-iphone", udid: "U1", state: "Shutdown" }] } }) } : MAC(cmd);
  const booted = (calls: string[][]) => calls.some((c) => c.join(" ") === "xcrun simctl boot U1");

  // @covers PHONETEST-04
  test("a busy Mac answers auto with WebKit and boots nothing", async () => {
    const { env: e, calls } = env("darwin", (c) => (c[0] === "node" ? { stdout: "[]" } : OFF(c)), true);
    e.loadPerCore = () => 8;
    const out = await phoneTest(e, { action: "open", url: "http://x" });
    expect(out).toContain("The Mac is busy");
    expect(out).toContain(BACKEND_NOTES["webkit-playwright"]);
    expect(booted(calls)).toBe(false);
  });

  // @covers PHONETEST-04
  test("a simulator asked by name waits for the load, and gives up with the reason", async () => {
    const { env: e, calls } = env("darwin", OFF, true);
    let slept = 0;
    e.loadPerCore = () => 8;
    e.sleep = async (s) => { slept += s; };
    const out = await phoneTest(e, { action: "open", url: "http://x", backend: "ios-simulator" });
    expect(out).toContain("still busy after 120s");
    expect(slept).toBe(120);
    expect(booted(calls)).toBe(false);

    let looks = 0;
    e.loadPerCore = () => (++looks > 3 ? 0.5 : 8);
    await phoneTest(e, { action: "open", url: "http://x", backend: "ios-simulator" });
    expect(booted(calls)).toBe(true);
  });

  // @covers PHONETEST-04
  test("a quiet Mac boots the simulator, and a busy one keeps using a booted one", async () => {
    const quiet = env("darwin", OFF, true);
    quiet.env.loadPerCore = () => 0.5;
    expect(await phoneTest(quiet.env, { action: "open", url: "http://x" })).toContain("ios-simulator");
    expect(booted(quiet.calls)).toBe(true);

    const busy = env("darwin", MAC, true);
    busy.env.loadPerCore = () => 8;
    expect(await phoneTest(busy.env, { action: "screenshot" })).toContain("Backend ios-simulator");
  });

  test("Linux falls back to WebKit and says it is not Safari on iOS", async () => {
    const { env: e } = env("linux", () => ({ stdout: JSON.stringify(["[log] hi"]) }), true);
    const out = await phoneTest(e, { action: "open", url: "http://x" });
    expect(out).toContain(BACKEND_NOTES["webkit-playwright"]);
    expect(out).toContain("[log] hi");
  });

  test("asking for the iOS simulator off macOS is refused with the reason", async () => {
    const { env: e } = env("linux", () => ({}), true);
    expect(await phoneTest(e, { action: "open", url: "http://x", backend: "ios-simulator" })).toContain("only on macOS");
  });

  test("nothing available says what to install, cloud admits it is not configured", async () => {
    const { env: e } = env("win32", () => ({}), false);
    expect(await phoneTest(e, { action: "open", url: "http://x" })).toContain("playwright install webkit");
    expect(await phoneTest(e, { action: "open", backend: "cloud" })).toContain("No cloud provider is configured");
  });

  test("the WebKit script requires the module by absolute path, the result names the page", async () => {
    expect(webkitScript("http://x", "/o.png", 0, "/pw/index.js")).toContain('require("/pw/index.js")');
    const { env: e } = env("linux", () => ({ stdout: "[]" }), true);
    expect(await phoneTest(e, { action: "open", url: "http://x" })).toContain("Page: http://x\n[media:");
  });

  test("iOS open returns the page console from the Web Inspector", async () => {
    const { env: e } = env("darwin", MAC);
    e.inspectConsole = async () => ({ page: "http://localhost:3000/", lines: ["[log] hello"] });
    const out = await phoneTest(e, { action: "open", url: "http://localhost:3000" });
    expect(out).toContain("from the Web Inspector");
    expect(out).toContain("[log] hello");
    expect(await phoneTest(e, { action: "console" })).toContain("[log] hello");
  });

  test("iOS console falls back to the system log and says why the inspector failed", async () => {
    const { env: e } = env("darwin", MAC);
    e.inspectConsole = async () => { throw new Error("socket gone"); };
    const out = await phoneTest(e, { action: "console" });
    expect(out).toContain("System log of Safari/WebContent");
    expect(out).toContain("socket gone");
  });

  test("Android takes the screenshot without a shell", async () => {
    const { env: e, calls } = env("win32", (c) => (c[0] === "adb" && c[1] === "devices" ? { stdout: "List\nemu\tdevice\n" } : {}));
    await phoneTest(e, { action: "screenshot", device: "android" });
    expect(calls.some((c) => c[0] === "sh")).toBe(false);
    expect(calls.some((c) => c.join(" ") === "adb -s emu exec-out screencap -p")).toBe(true);
  });
});
