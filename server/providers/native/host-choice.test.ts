/**
 * Which host runs a native turn: always the Rust binary, whatever tools the
 * turn carries, and how its processes are shared.
 *
 * @covers CCLI-04
 * @covers RT-03
 */
import { describe, test, expect } from "bun:test";
import { hostPool, turnHostBinary } from "./detached-turn";

describe("which turn host runs a turn", () => {
  test("TOPICS_TURN_HOST_BIN names the binary", () => {
    expect(turnHostBinary({ TOPICS_TURN_HOST_BIN: "/x/turn-host" })).toBe("/x/turn-host");
  });

  test("without TOPICS_TURN_HOST_BIN the release build next to the sources is the binary", () => {
    expect(turnHostBinary({}, { execPath: "/opt/bun/bin/bun", platform: "darwin", exists: () => false }).endsWith("native/turn-host/target/release/turn-host")).toBe(true);
  });

  test("an installed server finds the binary shipped beside its own executable", () => {
    const seen: string[] = [];
    const exists = (p: string) => { seen.push(p); return p === "/Applications/Topics.app/Contents/MacOS/turn-host"; };
    expect(turnHostBinary({}, { execPath: "/Applications/Topics.app/Contents/MacOS/topics-server", platform: "darwin", exists }))
      .toBe("/Applications/Topics.app/Contents/MacOS/turn-host");
    expect(seen).toEqual(["/Applications/Topics.app/Contents/MacOS/turn-host"]);
  });

  test("on Windows the binary beside the server and the build next to the sources carry .exe", () => {
    expect(turnHostBinary({}, { execPath: "/Program Files/Topics/topics-server.exe", platform: "win32", exists: (p) => p === "/Program Files/Topics/turn-host.exe" }))
      .toBe("/Program Files/Topics/turn-host.exe");
    expect(turnHostBinary({}, { execPath: "/Program Files/Topics/topics-server.exe", platform: "win32", exists: () => false })
      .endsWith("native/turn-host/target/release/turn-host.exe")).toBe(true);
  });

  test("TOPICS_TURN_HOST_BIN wins over a binary beside the executable", () => {
    expect(turnHostBinary({ TOPICS_TURN_HOST_BIN: "/x/turn-host" }, { execPath: "/a/topics-server", exists: () => true })).toBe("/x/turn-host");
  });

  test("the hosts share processes under one pool key, five turns each by default", () => {
    expect(hostPool({})).toEqual({ key: "native-turn-rust", max: 5, lifetime: 40 });
    expect(hostPool({ TOPICS_TURN_HOST_POOL_MAX: "3", TOPICS_TURN_HOST_POOL_LIFETIME: "7" })).toEqual({ key: "native-turn-rust", max: 3, lifetime: 7 });
  });

  test("TOPICS_TURN_HOST_POOL=0 is a process per turn, still on the pool protocol the host speaks", () => {
    expect(hostPool({ TOPICS_TURN_HOST_POOL: "0" })).toEqual({ key: "native-turn-rust", max: 1, lifetime: 1 });
  });
});
