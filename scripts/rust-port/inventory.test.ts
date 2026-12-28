/**
 * @covers RUSTSRV-12
 */
import { describe, expect, test } from "bun:test";
import { claimAccepts, collect, literalsOf, pathsIn, readClaim, routeProof } from "./inventory";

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
});
