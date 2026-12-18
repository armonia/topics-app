/**
 * @covers WIRE-02
 *
 * The JSON compression is wired into the REAL composition every listener calls
 * (`composeApiFetch`), not only tested as a function on its own: drop it from
 * the composition and the first test here goes red.
 */
import { describe, expect, test } from "bun:test";
import type { Server } from "bun";
import type { WSData } from "../types";
import { composeApiFetch } from "./listen";

const bigBody = JSON.stringify({
  tasks: Array.from({ length: 2_000 }, (_, i) => ({ id: `t${i}`, text: "a card on the board", status: "todo" })),
});

/** A front door that answers one large JSON route and lets WebSocket upgrades through. */
const frontDoor = (async (req: Request) => {
  if (new URL(req.url).pathname === "/ws") return undefined;
  return new Response(bigBody, { headers: { "Content-Type": "application/json" } });
}) as unknown as Parameters<typeof composeApiFetch>[0];

const fakeServer = {} as Server<WSData>;

function build(remote: boolean) {
  const logged: string[] = [];
  const fetch = composeApiFetch(frontDoor, {
    isRemotePeer: () => remote,
    logRequest: (method, pathname, status) => logged.push(`${method} ${pathname} ${status}`),
  });
  const call = (path: string, headers: Record<string, string> = {}) =>
    (fetch as (req: Request, fakeServer: Server<WSData>) => Promise<Response | undefined>).call(
      fakeServer, new Request(`http://h${path}`, { headers }), fakeServer,
    );
  return { call, logged };
}

describe("composeApiFetch: the handler every listener calls", () => {
  test("a large JSON route leaves compressed toward a remote peer that asked for it", async () => {
    const { call } = build(true);
    const res = await call("/api/boards/x/tasks", { "accept-encoding": "gzip" });
    expect(res?.headers.get("Content-Encoding")).toBe("gzip");
    expect(res?.headers.get("Vary")).toContain("Accept-Encoding");
    const inflated = Bun.gunzipSync(new Uint8Array(await res!.arrayBuffer()));
    expect(new TextDecoder().decode(inflated)).toBe(bigBody);
  });

  test("the same route leaves raw when the client did not ask", async () => {
    const { call } = build(true);
    const res = await call("/api/boards/x/tasks");
    expect(res?.headers.get("Content-Encoding")).toBeNull();
    expect(await res!.text()).toBe(bigBody);
  });

  test("the same route leaves raw toward loopback, even when asked", async () => {
    const { call } = build(false);
    const res = await call("/api/boards/x/tasks", { "accept-encoding": "br, gzip" });
    expect(res?.headers.get("Content-Encoding")).toBeNull();
  });

  test("a WebSocket upgrade passes through as undefined, and the other wrappers still run", async () => {
    const { call, logged } = build(true);
    expect(await call("/ws", { "accept-encoding": "gzip" })).toBeUndefined();
    await call("/api/boards/x/tasks", { "accept-encoding": "gzip" });
    expect(logged).toEqual(["GET /api/boards/x/tasks 200"]);
  });
});
