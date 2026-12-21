/**
 * Which host a native turn goes to: the flag, the tool-less rule, the fallback.
 *
 * @covers CCLI-04
 * @covers RT-03
 */
import { describe, test, expect } from "bun:test";
import { hostChoice, hostPool, historyHasImage, keychainTurnNeedsBun } from "./detached-turn";

const textOnly = { tools: [], mcpTools: [] };
const present = () => true;
const noHooks = () => false;
const rust = { TOPICS_NATIVE_HOST: "rust", TOPICS_CREDENTIALS_KEYCHAIN: "0" };
const tool = (name: string) => ({ name }) as never;

describe("which turn host runs a turn", () => {
  test("Bun by default, even when the Rust binary exists", () => {
    expect(hostChoice(textOnly, {}, present, noHooks).poolKey).toBe("native-turn");
  });

  test("the flag sends a text-only turn to the Rust binary, in its own pool", () => {
    const h = hostChoice(textOnly, { ...rust, TOPICS_NATIVE_HOST_BIN: "/x/turn-host" }, present, noHooks);
    expect(h).toEqual({ cliPath: "/x/turn-host", args: [], poolKey: "native-turn-rust" });
  });

  test("a turn whose every tool the Rust host runs goes to Rust", () => {
    const spec = { tools: [tool("read_file"), tool("write_file"), tool("edit_file")], mcpTools: [] };
    expect(hostChoice(spec, rust, present, noHooks).poolKey).toBe("native-turn-rust");
  });

  test("one tool the Rust host does not run keeps the whole turn on Bun", () => {
    const spec = { tools: [tool("read_file"), tool("bash")], mcpTools: [] };
    expect(hostChoice(spec, rust, present, noHooks).poolKey).toBe("native-turn");
  });

  test("the MCP fleet, a sub-agent policy, Topics tools and a delegation counter keep a turn on Bun", () => {
    const base = { tools: [tool("read_file")], mcpTools: [] };
    expect(hostChoice({ ...base, mcpTools: [tool("m")] }, rust, present, noHooks).poolKey).toBe("native-turn");
    expect(hostChoice({ ...base, policy: { allowed: null, noDelegation: true } }, rust, present, noHooks).poolKey).toBe("native-turn");
    expect(hostChoice({ ...base, topics: {} as never }, rust, present, noHooks).poolKey).toBe("native-turn");
    expect(hostChoice({ ...base, delegation: {} as never }, rust, present, noHooks).poolKey).toBe("native-turn");
  });

  test("declared lifecycle hooks keep a turn on Bun: the Rust host does not run them", () => {
    expect(hostChoice({ tools: [tool("read_file")], mcpTools: [] }, rust, present, () => true).poolKey).toBe("native-turn");
  });

  test("a long history goes to Rust (compaction is ported), one with an image stays on Bun", () => {
    const long = [{ role: "user", content: "x".repeat(400_000) }] as never;
    expect(hostChoice({ tools: [tool("read_file")], mcpTools: [], history: long }, rust, present, noHooks).poolKey).toBe("native-turn-rust");
    const shot = [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "read_file", input: { path: "a.png" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "a.png" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "" } }] }] },
    ] as never;
    expect(historyHasImage(shot)).toBe(true);
    expect(historyHasImage(long)).toBe(false);
    expect(hostChoice({ tools: [tool("read_file")], mcpTools: [], history: shot }, rust, present, noHooks).poolKey).toBe("native-turn");
  });

  test("on a Mac whose Keychain may own the token, a credential that would need renewing keeps the turn on Bun", () => {
    const now = 1_000_000_000;
    const file = (expiresAt: number) => () => JSON.stringify({ claudeAiOauth: { accessToken: "a", expiresAt } });
    const mac = { HOME: "/h" };
    expect(keychainTurnNeedsBun(mac, "darwin", file(now + 3_600_000), now)).toBe(false);
    expect(keychainTurnNeedsBun(mac, "darwin", file(now + 60_000), now)).toBe(true);
    expect(keychainTurnNeedsBun(mac, "darwin", () => { throw new Error("ENOENT"); }, now)).toBe(true);
    expect(keychainTurnNeedsBun({ ...mac, TOPICS_CREDENTIALS_KEYCHAIN: "0" }, "darwin", file(now - 1), now)).toBe(false);
    expect(keychainTurnNeedsBun(mac, "linux", file(now - 1), now)).toBe(false);
    expect(hostChoice(textOnly, { TOPICS_NATIVE_HOST: "rust" }, present, noHooks, () => true).poolKey).toBe("native-turn");
  });

  test("no binary on disk falls back to Bun", () => {
    expect(hostChoice(textOnly, rust, () => false, noHooks).poolKey).toBe("native-turn");
  });

  test("the pool key reaches the broker's pool options", () => {
    expect(hostPool({}, "native-turn-rust")?.key).toBe("native-turn-rust");
  });
});
