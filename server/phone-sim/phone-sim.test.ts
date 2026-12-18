import { describe, expect, test } from "bun:test";
/**
 * @covers PHONETEST-01
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BACKEND_NOTES, phoneTest, type PhoneEnv, type RunResult } from "./phone-sim";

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
});
