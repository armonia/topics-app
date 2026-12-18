/** @covers BROWSER-ON-PC-01 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectBrowserOnPc, exposedPorts, remoteBrowserEnabled } from "./browser-remote-pc";

describe("browser on the PC", () => {
  test("only on the Mac, never in tests, off by env", () => {
    expect(remoteBrowserEnabled({}, "darwin")).toBe(true);
    expect(remoteBrowserEnabled({}, "linux")).toBe(false);
    expect(remoteBrowserEnabled({ NODE_ENV: "test" }, "darwin")).toBe(false);
    expect(remoteBrowserEnabled({ TOPICS_BROWSER_ON_PC: "off" }, "darwin")).toBe(false);
  });

  test("never exposes the Topics server port or junk", () => {
    expect(exposedPorts({ TOPICS_BROWSER_EXPOSE_PORTS: "5173, 3333,abc,8080" })).toEqual(["5173", "8080"]);
    expect(exposedPorts({})).not.toContain("3333");
  });

  test("unreachable PC falls back with a log line", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brpc-"));
    const fake = path.join(dir, "pw-remote");
    fs.writeFileSync(fake, "#!/bin/sh\necho 'PC non risponde' >&2\nexit 75\n", { mode: 0o755 });
    const log = path.join(dir, "log");
    const env = { PW_OFFLOAD_PW_REMOTE: fake, PW_OFFLOAD_LOG: log, TOPICS_BROWSER_PC_WAIT_S: "10" };
    const pw = { chromium: { connect: async () => { throw new Error("must not connect"); } } };
    expect(await connectBrowserOnPc(pw as unknown as Parameters<typeof connectBrowserOnPc>[0], {}, env)).toBeNull();
    expect(fs.readFileSync(log, "utf8")).toContain("LOCALE(browser agenti: PC irraggiungibile, pw-remote uscito 75)");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("needsLocalEngine", () => {
  test("loopback on a port the PC cannot reach needs this machine", async () => {
    const { needsLocalEngine } = await import("./browser-remote-pc");
    expect(needsLocalEngine("http://127.0.0.1:3535/p")).toBe(true);
    expect(needsLocalEngine("https://127.0.0.1:3333/api/media?path=a")).toBe(true);
    expect(needsLocalEngine("http://localhost/")).toBe(true);
    expect(needsLocalEngine("http://127.0.0.1:5173/")).toBe(false);
    expect(needsLocalEngine("https://example.com:3535/")).toBe(false);
    expect(needsLocalEngine("about:blank")).toBe(false);
  });
});
