/**
 * @covers CLITRANS-01, CLI-02
 */
import { describe, expect, test } from "bun:test";
import { nameFor, parseListen, parsePs, runPsj } from "./psj";

describe("topics psj", () => {
  test("parsePs keeps the full command with spaces", () => {
    const [p] = parsePs("  42     1 me   1.5  2048 01:02 /Applications/My App.app/Contents/MacOS/My App --x\n");
    expect(p).toMatchObject({ pid: 42, user: "me", cpu: 1.5, mem: 2, etime: "01:02" });
    expect(p.cmd).toBe("/Applications/My App.app/Contents/MacOS/My App --x");
  });

  test("parseListen merges dual-stack rows and flags LAN exposure", () => {
    const raw = [
      "COMMAND PID USER FD TYPE DEVICE SIZE NODE NAME",
      "node 10 me 1u IPv4 0 0t0 TCP 127.0.0.1:3333 (LISTEN)",
      "node 10 me 2u IPv6 0 0t0 TCP *:3333 (LISTEN)",
      "bun 11 me 1u IPv4 0 0t0 TCP [::1]:80 (LISTEN)",
    ].join("\n");
    const m = parseListen(raw);
    expect([...m.get(10)!.entries()]).toEqual([["3333", true]]);
    expect(m.get(11)!.get("80")).toBe(false);
  });

  test("nameFor names a runtime by its script and project", () => {
    const pr = { pid: 1, user: "u", cpu: 0, mem: 0, etime: "0", cmd: "node /x/Projects/demo/server.js --flag" };
    expect(nameFor(pr, "")).toEqual({ name: "node:server.js", project: "demo" });
  });

  test("nameFor reads the program past the space of Application Support", () => {
    const named = (cmd: string) => nameFor({ pid: 1, user: "u", cpu: 0, mem: 0, etime: "0", cmd }, "").name;
    const support = "/Users/u/Library/Application Support";
    expect(named(`${support}/jarvis-channels/jarvis-channels run`)).toBe("jarvis-channels");
    expect(named(`${support}/Steam/steamapps/steamclean`)).toBe("steamclean");
    expect(named(`${support}/tool/bin/node /x/server.js --flag`)).toBe("node:server.js");
    expect(named("/usr/local/bin/redis-server --dir /Users/u/Library/Application Support/redis")).toBe("redis-server");
  });

  test("--help exits 0 with usage", async () => {
    const r = await runPsj(["--help"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("usage: topics psj");
  });
});
