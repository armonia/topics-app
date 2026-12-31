/** @covers TURN-CEILING-05 */
import { describe, expect, test } from "bun:test";
import { cpuPercent, parseGpuPercent, parseThermalState } from "./heat-sensors";
import { classifyCommand, toolName } from "../../scripts/lib/usage/heat-jobs";

describe("heat sensors", () => {
  test("parses the macOS tools, and a mute one is not zero", () => {
    expect(parseGpuPercent('"PerformanceStatistics" = {"Device Utilization %"=43,"Renderer Utilization %"=12}')).toBe(43);
    expect(parseGpuPercent("")).toBeNull();
    expect(parseThermalState("2\n")).toBe(2);
    expect(parseThermalState("")).toBeNull();
    expect(cpuPercent({ idle: 100, total: 200 }, { idle: 125, total: 300 })).toBe(75);
    expect(cpuPercent(null, { idle: 1, total: 2 })).toBeNull();
  });

  test("a test run is never taken for a compile", () => {
    for (const cmd of ["cargo test --release", "swift test", "bun run test", "xcodebuild -scheme App test", "node /x/playwright test"]) {
      expect(classifyCommand(cmd)).toBe("test");
    }
    for (const cmd of ["cargo build --release", "swift build", "/usr/bin/swiftc -O a.swift", "vite build", "bun /w/node_modules/.bin/eslint ."]) {
      expect(classifyCommand(cmd)).toBe("compile");
    }
    expect(classifyCommand("vite preview --port 4000")).toBe("other");
    expect(toolName("node /w/node_modules/typescript/bin/tsc -p .")).toBe("tsc");
  });
});
