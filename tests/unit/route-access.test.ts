/**
 * Every route that writes says who may call it, in route-access.list.ts. The
 * routes are read off the sources (scripts/route-inventory.ts), of the Bun
 * server and of the Rust front, so a new one cannot arrive undeclared. The Rust
 * server mounts Bun's routes in its crates: each write mounted there has to be
 * one the list declares.
 *
 * @covers ROUTE-ACCESS-01
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { inventoryOf } from "../../scripts/route-inventory";
import { isIdentityExemptPath } from "../../server/lib/device-auth";
import { isGuestAllowedMethod, isGuestAllowedPath } from "../../server/lib/grants";
import { isBillingWebhookPath } from "../../server/routes/billing";
import { isPrimaryConfirmPath } from "../../server/routes/nodes-primary";
import { GUEST_WRITES, INDIRECT_ACCESS, ROUTE_ACCESS } from "./route-access.list";

const ROOT = resolve(import.meta.dir, "../..");
const inventory = inventoryOf(ROOT);

function undeclared(found: ReturnType<typeof inventoryOf>): string[] {
  return [
    ...[...found.routes.keys()].filter((r) => !(r in ROUTE_ACCESS)),
    ...found.unread.filter((u) => !(u in INDIRECT_ACCESS)),
  ].sort();
}

/** A path the router's regex accepts: classes filled, optional groups dropped, the first branch taken. */
function sampleOfRegex(literal: string): string {
  const source = literal.slice(1, literal.lastIndexOf("/"));
  return source
    .replace(/^\^|\$$/g, "")
    .replace(/\((?:\\.|[^()\\])*\)\?/g, "")
    .replace(/\[(?:\\.|[^\]\\])*\][+*]/g, "x")
    .replace(/\(\?:/g, "(")
    .replace(/\(([^()|]*)\|[^()]*\)/g, "$1")
    .replace(/[()]/g, "")
    .replace(/\\(.)/g, "$1");
}

/** `<METHOD> <path key>` as a concrete request the gate functions can judge. */
function sampleRequest(route: string): { method: string; path: string } {
  const space = route.indexOf(" ");
  const method = route.slice(0, space);
  const key = route.slice(space + 1);
  const path = key.startsWith("/^") ? sampleOfRegex(key) : key.replace(/:\w+/g, "x").replace(/\*$/, "x");
  const matches = !key.startsWith("/^") || new RegExp(key.slice(1, key.lastIndexOf("/"))).test(path);
  if (!matches) throw new Error(`no sample path for ${route}: ${path}`);
  return { method: method === "ANY" ? "POST" : method, path };
}

describe("every writing route says who may call it", () => {
  test("no route of server/routes or server-rs is missing from the list", () => {
    expect(undeclared(inventory)).toEqual([]);
  });

  test("the list names no route the sources no longer serve", () => {
    expect(Object.keys(ROUTE_ACCESS).filter((r) => !inventory.routes.has(r))).toEqual([]);
    expect(Object.keys(INDIRECT_ACCESS).filter((u) => !inventory.unread.includes(u))).toEqual([]);
  });

  test("public is exactly what the access gate lets through without an identity", () => {
    const wrong = Object.entries(ROUTE_ACCESS).filter(([route, caller]) => {
      const { method, path } = sampleRequest(route);
      const exempt = isIdentityExemptPath(path, method) || isBillingWebhookPath(path) || isPrimaryConfirmPath(path);
      return exempt !== (caller === "public");
    });
    expect(wrong).toEqual([]);
  });

  test("the writes a guest gets past the gate are the declared ones", () => {
    const open = Object.keys(ROUTE_ACCESS).filter((route) => {
      const { method, path } = sampleRequest(route);
      return isGuestAllowedPath(path) && isGuestAllowedMethod(path, method);
    });
    expect(open.sort()).toEqual([...GUEST_WRITES].sort());
  });
});

describe("a route nobody declared turns the check red", () => {
  const added = (file: string, source: string) => undeclared(inventoryOf(ROOT, [{ file, source }]));
  const router = (body: string) => `export async function r(req: Request, url: URL, pathname: string, method: string) {\n${body}\n}`;

  test.each([
    ["an exact path", `if (pathname === "/api/fake" && method === "POST") return new Response();`, "POST /api/fake"],
    ["a pattern under a method test", `const m = matchRoute(pathname, "/api/fake/:id");\nif (m) { if (method === "DELETE") return new Response(); }`, "DELETE /api/fake/:id"],
    ["a guard clause", `if (pathname !== "/api/fake" || method !== "PUT") return null;\nreturn new Response();`, "PUT /api/fake"],
    ["no method test at all", `if (pathname === "/api/fake") return new Response();`, "ANY /api/fake"],
    ["a switch on the method", `if (pathname === "/api/fake") { switch (method) { case "PATCH": return new Response(); } }`, "PATCH /api/fake"],
    ["a path it cannot read", `if (pathname.endsWith("/fake") && method === "POST") return new Response();`, `server/routes/fake.ts :: if (pathname.endsWith("/fake") && method === "POST") return new Response();`],
  ])("%s", (_name, body, expected) => {
    expect(added("server/routes/fake.ts", router(body))).toEqual([expected]);
  });

  test("a route mounted on the Rust front", () => {
    expect(added("server-rs/src/fake.rs", `let r = Router::new().route("/api/fake", get(list).post(create));`)).toEqual(["POST /api/fake"]);
  });
});

/** Mounted writes whose path the list holds in another shape. */
const RUST_MOUNTS_DECLARED_ELSEWHERE = [
  // INDIRECT_ACCESS: server/routes/agent-config.ts tests the four paths after one method guard.
  "POST /api/agent-config/chat", "POST /api/agent-config/job", "POST /api/agent-config/persona", "POST /api/agent-config/route",
  // Declared as `PATCH /api/mail-rules` and `DELETE /api/mail-rules`: the Bun router guards the prefix.
  "DELETE /api/mail-rules/{id}", "PATCH /api/mail-rules/{id}",
  // Declared verb by verb; mounted only when the server runs for a test (`test_surface.rs`, `enabled`).
  "POST /api/test/tasks/{task_id}/{verb}",
  // The server without Bun only (CHAT-RUN-06), no Bun route to declare them from:
  // the person in the window that pressed Run; a guest and an agent are refused in the route.
  "POST /api/sessions/{sessionKey}/command-runs/{runId}/confirm",
  "POST /api/sessions/{sessionKey}/command-runs/{runId}/password",
  // Placement triage, served by the Rust server only (`jobs/placement.rs`): the access
  // gate alone (owner), and the handler turns a guest away.
  "POST /api/boards/{projectId}/triage/run", "POST /api/boards/{projectId}/triage/{id}/{action}",
  // Not routes of Topics: the fake sessions API a test serves on the loopback (`cloud_pictures_tests.rs`).
  "POST /v1/sessions", "POST /v1/sessions/{id}/archive", "POST /v1/sessions/{id}/events",
];

/** What follows `from` up to the parenthesis that closes the call it is inside. */
function handlersFrom(code: string, from: number): string {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (code[i] === "(") depth++;
    if (code[i] === ")" && depth-- === 0) return code.slice(from, i);
  }
  return code.slice(from);
}

/**
 * `<METHOD> <path>` of every `.route("…", post(…))` of a Rust source that no
 * declared route answers to. `any(…)` and computed paths are not read: those
 * doors are held by the contract (tests/contract), against Bun's.
 */
function undeclaredMounts(source: string): string[] {
  const code = source.replace(/\/\/.*$/gm, "");
  return [...code.matchAll(/\.route\s*\(\s*"([^"]*)"\s*,/g)].flatMap((mount) => {
    const path = mount[1]!;
    const sample = path.replace(/\{\*?\w+\}/g, "x");
    return [...handlersFrom(code, mount.index + mount[0].length).matchAll(/\b(post|put|patch|delete)\s*\(/g)]
      .map((m) => m[1]!.toUpperCase())
      .filter((method) => !Object.keys(ROUTE_ACCESS).some((key) => {
        const wanted = sampleRequest(key);
        const pattern = key.slice(key.indexOf(" ") + 1);
        if (!key.startsWith("ANY ") && !key.startsWith(`${method} `)) return false;
        return pattern.startsWith("/^") ? new RegExp(pattern.slice(1, pattern.lastIndexOf("/"))).test(sample) : wanted.path === sample;
      }))
      .map((method) => `${method} ${path}`);
  });
}

describe("the writes the Rust server mounts", () => {
  test("each is one the list declares", () => {
    const dirs = ["server-rs/src", ...readdirSync(join(ROOT, "native")).filter((n) => n.startsWith("server-")).map((n) => `native/${n}/src`)];
    const sources = dirs.flatMap((dir) => (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter((n) => n.endsWith(".rs"))
      .map((n) => readFileSync(join(ROOT, dir, n), "utf8")));
    expect([...new Set(sources.flatMap(undeclaredMounts))].sort()).toEqual([...RUST_MOUNTS_DECLARED_ELSEWHERE].sort());
  });

  test("one nobody declared is named", () => {
    expect(undeclaredMounts(`Router::new().route("/api/fake/{id}", get(read).delete(remove));`)).toEqual(["DELETE /api/fake/{id}"]);
  });
});
