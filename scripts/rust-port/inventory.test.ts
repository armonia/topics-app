/**
 * @covers RUSTSRV-12
 */
import { describe, expect, test } from "bun:test";
import { armOf, arms, claimAccepts, collect, handlerOf, literalsOf, pathsIn, readClaim, registrations, routeProof, snakeCase, startupCalls, testModuleStart } from "./inventory";

const goal = readClaim("claim  topicsRouter server/routes/topics.ts:10 POST pattern /api/topics/:id/goal")!;

describe("the inventory of the Bun server", () => {
  test("reads a claim and accepts the paths under it", () => {
    expect(goal).toEqual({ methods: ["POST"], kind: "pattern", value: "/api/topics/:id/goal", at: "server/routes/topics.ts:10" });
    expect(claimAccepts(goal, "/api/topics/x1/goal")).toBe(true);
    expect(claimAccepts(goal, "/api/topics/x1/goal/steps")).toBe(false);
    const output = readClaim("claim  r server/routes/a.ts:1 ANY regex /^\\/api\\/scripts\\/([^/]+)\\/output$/")!;
    expect(claimAccepts(output, "/api/scripts/abc/output")).toBe(true);
    expect(literalsOf(output)).toEqual(["api", "scripts", "output"]);
  });

  test("fills the placeholders a test writes", () => {
    expect(pathsIn('get(`/api/topics/${topic.id}/goal?x=1`)')).toEqual(["/api/topics/x1/goal"]);
    expect(pathsIn('format!("/api/topics/{id}/goal")')).toEqual(["/api/topics/x1/goal"]);
  });

  test("a write route is proven only with its method nearby", () => {
    const reads = [{ file: "a.test.ts", lines: ['await get("/api/topics/t1/goal");'] }];
    const writes = [{ file: "b.test.ts", lines: ["", 'await send("POST", "/api/topics/t1/goal", {});'] }];
    expect(routeProof(goal, reads)).toBeNull();
    expect(routeProof(goal, writes)).toBe("b.test.ts:2");
  });

  test("names the first place of each item", () => {
    const found = collect([{ file: "server/a.ts", lines: ["", "env.TOPICS_X ?? env.TOPICS_X"] }], /\benv\.([A-Z_]+)/g);
    expect([...found]).toEqual([["TOPICS_X", "server/a.ts:2"]]);
  });

  test("the handler of a route is the line that declares it, with its method", () => {
    const declared = registrations([{ file: "native/a.rs", lines: [
      'use super::wait_for_goal;',
      '// "/api/topics/{id}/goal" in a comment',
      '.route("/api/topics/{id}", get(read_topic))',
      '.route(',
      '    "/api/topics/{id}/goal",',
      '    post(set_goal),',
      ')',
      '.route("/api/{*rest}", any(fallback))',
    ] }]);
    expect(handlerOf(goal, declared)).toBe("native/a.rs:5");
    const reading = readClaim("claim  r server/routes/a.ts:1 GET pattern /api/topics/:id/goal")!;
    expect(handlerOf(reading, declared)).toBeNull();
  });

  test("reads what the boot starts, and the name Rust would give it", () => {
    const calls = startupCalls([{ file: "server.ts", lines: ["  void sweepScratch(run);", "  // startNothing()", "const x = loadAll();"] }]);
    expect([...calls.keys()]).toEqual(["sweepScratch"]);
    expect(snakeCase("sweepStaleChecksLights")).toBe("sweep_stale_checks_lights");
  });

  test("a family written with a base, and a sub-path picked by an arm, are declarations", () => {
    const declared = registrations([{ file: "native/a/src/lib.rs", lines: [
      'let base = "/api/topics/{id}";',
      '.route(&format!("{base}/goal"), post(set_goal))',
    ] }]);
    expect(handlerOf(goal, declared)).toBe("native/a/src/lib.rs:2");
    const branches = arms([{ file: "native/a/src/lib.rs", lines: ['        ("POST", "goal") => set_goal(),'] }]);
    expect(armOf(goal, branches, (_, family) => family === "topics")).toBe("native/a/src/lib.rs:1");
    expect(armOf(goal, branches, () => false)).toBeNull();
  });

  test("a single test-only item does not end the code of a file", () => {
    expect(testModuleStart(["#[cfg(test)]", "fn only_for_tests() {}", "fn served() {}", "#[cfg(test)]", '#[path = "t.rs"]', "mod tests;"])).toBe(3);
    expect(testModuleStart(["fn served() {}"])).toBe(-1);
  });
});
