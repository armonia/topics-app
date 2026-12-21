/**
 * Which host a native turn goes to: the flag, the tool-less rule, the fallback.
 *
 * @covers CCLI-04
 */
import { describe, test, expect } from "bun:test";
import { hostChoice, hostPool } from "./detached-turn";

const textOnly = { tools: [], mcpTools: [] };
const present = () => true;

describe("which turn host runs a turn", () => {
  test("Bun by default, even when the Rust binary exists", () => {
    expect(hostChoice(textOnly, {}, present).poolKey).toBe("native-turn");
  });

  test("the flag sends a text-only turn to the Rust binary, in its own pool", () => {
    const h = hostChoice(textOnly, { TOPICS_NATIVE_HOST: "rust", TOPICS_NATIVE_HOST_BIN: "/x/turn-host" }, present);
    expect(h).toEqual({ cliPath: "/x/turn-host", args: [], poolKey: "native-turn-rust" });
  });

  test("a turn with tools stays on Bun: the tool loop is not ported", () => {
    const env = { TOPICS_NATIVE_HOST: "rust" };
    expect(hostChoice({ tools: [{ name: "bash" } as never], mcpTools: [] }, env, present).poolKey).toBe("native-turn");
    expect(hostChoice({ tools: [], mcpTools: [{ name: "m" } as never] }, env, present).poolKey).toBe("native-turn");
  });

  test("no binary on disk falls back to Bun", () => {
    expect(hostChoice(textOnly, { TOPICS_NATIVE_HOST: "rust" }, () => false).poolKey).toBe("native-turn");
  });

  test("the pool key reaches the broker's pool options", () => {
    expect(hostPool({}, "native-turn-rust")?.key).toBe("native-turn-rust");
  });
});
