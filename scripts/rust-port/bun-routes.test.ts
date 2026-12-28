/**
 * The list the Rust server tells a missing route from a made-up address with.
 *
 * @covers RUSTSRV-10
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readRoutes } from "./bun-route-reader";
import { BUN_ROUTES, bunRoutes, internalRoutesOf, linesOf, NO_ROUTES } from "./bun-routes";

const ROOT = resolve(import.meta.dir, "../..");
const inRouter = (body: string) => `const RUNS = "/api/runs";\nexport async function router(req, url, pathname, method) {\n${body}\n}`;
const read = (body: string) => linesOf(readRoutes(inRouter(body), "/router.ts").routes);

test("the committed list is what the routers say today", () => {
  expect(readFileSync(BUN_ROUTES, "utf8")).toBe(bunRoutes());
}, 60_000);

test("a source said to answer nothing exists, and what it names in full is answered elsewhere", () => {
  const values = new Set(readFileSync(BUN_ROUTES, "utf8").split("\n").map((l) => l.split(" ").slice(1).join(" ")));
  for (const file of Object.values(NO_ROUTES).flat()) {
    expect(existsSync(join(ROOT, file))).toBe(true);
    const lost = readRoutes(readFileSync(join(ROOT, file), "utf8"), join(ROOT, file)).routes.filter((r) => r.kind === "exact" && !values.has(`exact ${r.value}`));
    expect({ file, lost }).toEqual({ file, lost: [] });
  }
});

describe("the methods of an address", () => {
  test("the ones asked together with it, before it or around it", () => {
    expect(read(`if (pathname === "/api/a" && method === "GET") return x();`)).toEqual(["GET exact /api/a"]);
    expect(read(`if (method === "POST") { if (pathname === "/api/a") return x(); }`)).toEqual(["POST exact /api/a"]);
    expect(read(`if (pathname !== "/api/a" || method !== "PUT") return null; return x();`)).toEqual(["PUT exact /api/a"]);
    expect(read(`const m = method === "GET" && pathname.match(/^\\/api\\/a\\/([^/]+)$/); if (m) return x(m[1]);`)).toEqual(["GET regex ^/api/a/([^/]+)$"]);
  });

  test("the ones the code past it names, however deep", () => {
    expect(read(`const m = matchRoute(pathname, "/api/a/:id"); if (!m) return null; try { if (method === "GET") return x(); if (method === "DELETE") return y(); } catch {} return null;`)).toEqual(["DELETE|GET pattern /api/a/:id"]);
  });

  test("any, when the code names none or hands the method on", () => {
    expect(read(`if (pathname === "/api/a") return x();`)).toEqual(["ANY exact /api/a"]);
    expect(read(`if (pathname === "/api/a") { if (method === "GET") return x(); return other(req, method); }`)).toEqual(["ANY exact /api/a"]);
  });
});

describe("an address taken to pieces", () => {
  test("keeps its whole prefix", () => {
    expect(read(`if (pathname !== "/api/jobs" && !pathname.startsWith("/api/jobs/")) return null; const parts = pathname.slice(9).split("/"); if (method === "GET") return x(parts); return null;`))
      .toEqual(["GET exact /api/jobs", "GET prefix /api/jobs/"]);
    expect(read(`if (pathname.startsWith("/api/hub/")) { rest = pathname.slice(9); } else return null; return fetch(rest, { method });`)).toEqual(["ANY prefix /api/hub/"]);
    expect(read(`if (method === "GET" && (pathname === "/api/people" || pathname.startsWith("/api/people/"))) return x(pathname.slice(12));`)).toEqual(["GET exact /api/people", "GET prefix /api/people/"]);
  });

  test("a prefix in front of routes read in full is only their gate", () => {
    expect(read(`if (!pathname.startsWith("/api/plan")) return null; if (pathname === "/api/plan/a" && method === "GET") return x();`)).toEqual(["GET exact /api/plan/a"]);
  });

  test("the closest prefix gets it, not the gate of the router", () => {
    expect(read(`if (!pathname.startsWith("/api/auth/")) return null; if (method === "PATCH" && pathname.startsWith("/api/auth/devices/")) return x(pathname.slice(18));`)).toEqual(["PATCH prefix /api/auth/devices/"]);
  });
});

test("a constant, a set and a template are read through", () => {
  expect(read(`if (pathname === RUNS && method === "GET") return x();`)).toEqual(["GET exact /api/runs"]);
  expect(read("if (pathname === `${RUNS}/last` && method === \"GET\") return x();")).toEqual(["GET exact /api/runs/last"]);
  expect(read("if (method === \"POST\" && pathname === `/api/tasks/${id}/run`) return x();")).toEqual(["POST pattern /api/tasks/:part/run"]);
  expect(read(`const OWN = new Set(["/api/a", "/api/b"]); if (!OWN.has(pathname)) return null; if (method === "POST") return x();`)).toEqual(["POST exact /api/a", "POST exact /api/b"]);
});

test("an address that cannot be read is said, never dropped", () => {
  expect(readRoutes(inRouter(`if (pathname.startsWith(req.base)) return x();`), "/router.ts").unread).toEqual([`3: pathname.startsWith(req.base)`]);
  expect(readRoutes(inRouter(`return x(pathname.split("/"));`), "/router.ts").unread).toEqual([`3: pathname.split`]);
});

test("one address is one line, with the methods of all who answer it", () => {
  const exact = (methods: string[] | null) => ({ kind: "exact" as const, value: "/api/a", methods });
  expect(linesOf([exact(["POST"]), exact(["GET"])])).toEqual(["GET|POST exact /api/a"]);
  expect(linesOf([exact(["POST"]), exact(null)])).toEqual(["ANY exact /api/a"]);
});

test("the internal paths are read from the literals", () => {
  expect(internalRoutesOf(['askedByFront(req, "/__front/gate")', 'pathname === "/__daemon/idle" || "/__daemon/"'])).toEqual([
    "ANY exact /__daemon/idle",
    "ANY exact /__front/gate",
  ]);
});
