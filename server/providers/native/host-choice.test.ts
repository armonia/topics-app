/**
 * Which host a native turn goes to: Rust whenever its binary exists, whatever
 * tools the turn carries; Bun only without a binary.
 *
 * @covers CCLI-04
 * @covers RT-03
 */
import { describe, test, expect } from "bun:test";
import { hostChoice, hostPool } from "./detached-turn";

const present = () => true;

describe("which turn host runs a turn", () => {
  test("Rust when the binary exists, from TOPICS_NATIVE_HOST_BIN", () => {
    const h = hostChoice({ TOPICS_NATIVE_HOST_BIN: "/x/turn-host" }, present);
    expect(h).toEqual({ cliPath: "/x/turn-host", args: [], poolKey: "native-turn-rust" });
  });

  test("TOPICS_NATIVE_HOST=bun no longer sends a turn back to Bun", () => {
    expect(hostChoice({ TOPICS_NATIVE_HOST: "bun" }, present).poolKey).toBe("native-turn-rust");
  });

  test("without TOPICS_NATIVE_HOST_BIN the release build next to the sources is the binary", () => {
    const seen: string[] = [];
    const h = hostChoice({}, (p) => { seen.push(p); return true; });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.endsWith("native/turn-host/target/release/turn-host")).toBe(true);
    expect(h.cliPath).toBe(seen[0]!);
  });

  test("no binary on disk falls back to Bun", () => {
    const h = hostChoice({}, () => false);
    expect(h.poolKey).toBe("native-turn");
    expect(h.cliPath).toBe(process.execPath);
    expect(h.args[0]!.endsWith("turn-host.ts")).toBe(true);
  });

  test("the pool key reaches the broker's pool options", () => {
    expect(hostPool({}, "native-turn-rust")?.key).toBe("native-turn-rust");
  });
});
