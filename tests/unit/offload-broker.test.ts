import { describe, expect, test } from "bun:test";
/** @covers MACHINE-30 */
import { parseOffloadConfig, runnersToDrop, runnersToLaunch, sshArgs, tunnelArgs } from "../../scripts/offload-broker-core";
import { countLogLines } from "../../scripts/test-placement-report-lib";

const cfg = parseOffloadConfig(
  JSON.stringify({ ssh: { host: "box", user: "ci", port: 2222 }, runnerSlots: 4, tunnel: { localPort: 9000, remoteHost: "127.0.0.1", remotePort: 22 } }),
)!;

describe("offload broker", () => {
  test("rejects invalid or option-like config", () => {
    expect(parseOffloadConfig(null)).toBeNull();
    expect(parseOffloadConfig("{bad")).toBeNull();
    expect(parseOffloadConfig(JSON.stringify({ ssh: { host: "-oProxyCommand=x" }, runnerSlots: 1 }))).toBeNull();
    expect(parseOffloadConfig(JSON.stringify({ ssh: { host: "h" }, runnerSlots: 0 }))).toBeNull();
  });
  test("launches one runner per waiting job within the free slots", () => {
    expect(runnersToLaunch(10, 1, cfg)).toBe(3);
    expect(runnersToLaunch(2, 0, cfg)).toBe(2);
    expect(runnersToLaunch(3, 9, cfg)).toBe(0);
  });
  test("drops idle runners only once the run is over", () => {
    const rs = [{ id: 1, busy: true }, { id: 2, busy: false }];
    expect(runnersToDrop(rs, true)).toEqual([]);
    expect(runnersToDrop(rs, false)).toEqual([2]);
  });
  test("builds ssh and tunnel argv", () => {
    expect(sshArgs(cfg, "true").slice(-4)).toEqual(["-p", "2222", "ci@box", "true"]);
    expect(tunnelArgs(cfg)).toContain("127.0.0.1:9000:127.0.0.1:22");
    expect(tunnelArgs({ ...cfg, tunnel: undefined })).toBeNull();
  });
  test("counts text-log lines by capture group", () => {
    const now = new Date(2026, 0, 2, 12, 0, 0).getTime();
    const text = ["2026-01-02 11:00:00 PASS(solo-mac:x)", "2026-01-02 11:30:00 PASS(solo-mac:y)", "2025-12-01 10:00:00 PASS(old:z)"].join("\n");
    expect([...countLogLines(text, now, 48, /PASS\((\S+?)[):]/)]).toEqual([["solo-mac", 2]]);
  });
});
