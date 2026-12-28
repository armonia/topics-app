/**
 * The list the Rust server tells a missing route from a made-up address with.
 *
 * @covers RUSTSRV-06
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BUN_ROUTES, bunRoutes, internalRoutesOf, routesOf } from "./bun-routes";

test("the committed list is what the routers say today", () => {
  expect(readFileSync(BUN_ROUTES, "utf8")).toBe(bunRoutes());
}, 60_000);

test("a claim keeps its methods and its shape; the guard of a namespace is no route", () => {
  const claims = [
    "claim  topicsRouter server/routes/topics.ts:481 GET exact /api/topics",
    "claim  topicsRouter server/routes/other.ts:9 GET exact /api/topics",
    "claim  authRouter server/routes/auth.ts:1193 DELETE regex /^\\/api\\/auth\\/people\\/[^/]+$/",
    "claim  topicsRouter server/routes/browser-bridge.ts:321 ANY regex /^\\/api\\/sessions\\/([^/]+)\\/browser(?:\\/|$)/",
    "check-route-shadowing: 60 routers, 653 claims",
  ];
  expect(routesOf(claims.join("\n"))).toEqual(["DELETE regex ^/api/auth/people/[^/]+$", "GET exact /api/topics"]);
});

test("the internal paths are read from the literals", () => {
  expect(internalRoutesOf(['askedByFront(req, "/__front/gate")', 'pathname === "/__daemon/idle" || "/__daemon/"'])).toEqual([
    "ANY exact /__daemon/idle",
    "ANY exact /__front/gate",
  ]);
});
