/**
 * Which host a native turn goes to: the default, the way back, the fallback.
 *
 * @covers CCLI-04
 * @covers RT-03
 */
import { describe, test, expect } from "bun:test";
import { hostChoice, hostPool } from "./detached-turn";

const textOnly = { tools: [], mcpTools: [] };
const present = () => true;
const tool = (name: string) => ({ name }) as never;

describe("which turn host runs a turn", () => {
  test("Rust by default when the binary exists", () => {
    const h = hostChoice(textOnly, { TOPICS_NATIVE_HOST_BIN: "/x/turn-host" }, present);
    expect(h).toEqual({ cliPath: "/x/turn-host", args: [], poolKey: "native-turn-rust" });
  });

  test("TOPICS_NATIVE_HOST=bun is the way back", () => {
    expect(hostChoice(textOnly, { TOPICS_NATIVE_HOST: "bun" }, present).poolKey).toBe("native-turn");
  });

  test("file tools, bash, MCP tools and a sub-agent policy all go to Rust", () => {
    const spec = { tools: [tool("read_file"), tool("write_file"), tool("edit_file"), tool("bash")], mcpTools: [tool("m")], policy: { allowed: null, noDelegation: true } };
    expect(hostChoice(spec, {}, present).poolKey).toBe("native-turn-rust");
  });

  test("one tool the Rust host does not run keeps the whole turn on Bun", () => {
    expect(hostChoice({ tools: [tool("read_file"), tool("todo_write")], mcpTools: [] }, {}, present).poolKey).toBe("native-turn");
  });

  test("Topics tools go to Rust when the turn carries their context and lists them; a delegation counter too", () => {
    const topics = { baseUrl: "http://x", sessionKey: "topic:a" };
    const spec = { tools: [tool("read_file"), tool("get_goal")], mcpTools: [], topics, topicsTools: ["get_goal", "spawn_agent"], delegation: { inline: 3, next: 25 } };
    expect(hostChoice(spec, {}, present).poolKey).toBe("native-turn-rust");
  });

  test("a Topics tool name without the context, or missing from the list, keeps the turn on Bun", () => {
    const base = { tools: [tool("read_file"), tool("get_goal")], mcpTools: [] };
    expect(hostChoice({ ...base, topicsTools: ["get_goal"] }, {}, present).poolKey).toBe("native-turn");
    expect(hostChoice({ ...base, topics: { baseUrl: "http://x", sessionKey: "topic:a" }, topicsTools: ["spawn_agent"] }, {}, present).poolKey).toBe("native-turn");
  });

  test("no binary on disk falls back to Bun", () => {
    expect(hostChoice(textOnly, {}, () => false).poolKey).toBe("native-turn");
  });

  test("the pool key reaches the broker's pool options", () => {
    expect(hostPool({}, "native-turn-rust")?.key).toBe("native-turn-rust");
  });
});
