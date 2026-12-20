/**
 * The person's answer to a connection request goes through the real route
 * with a key registered: the interface mark alone gets 403, the app's
 * signature passes, and approve runs the renewal once. An agent cannot
 * approve its own access.
 *
 * @covers CONN-05
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyObject } from "node:crypto";
import type { AppContext, RouteHandler } from "../types";
import { createConnectionsRouter } from "./connections";
import { migratedDb } from "../schedule/command-test-support";
import { newConnection, saveConnections, type CommandRunner } from "../services/connections-registry";
import { loadRequests, openRequest } from "../services/connection-requests";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";

const DAEMON_TOKEN = { "x-daemon-token": "d".repeat(64) };
let key: KeyObject;
let dir: string;
let router: RouteHandler;
let requestsFile: string;
let requestId: string;
const calls: string[] = [];

beforeEach(async () => {
  key = (await enrollTestKey()).privateKey;
  dir = mkdtempSync(join(tmpdir(), "conn-req-route-"));
  const connectionsFile = join(dir, "connections.json");
  requestsFile = join(dir, "connection-requests.json");
  const row = { ...newConnection({ name: "Service A", checkCommand: ["check"], renewCommand: ["renew"], account: "account-label" })!, status: "needs-person" as const, failedRounds: 2 };
  saveConnections([row], connectionsFile);
  requestId = openRequest(row, { file: requestsFile }).request.id;
  calls.length = 0;
  let renewed = false;
  const run: CommandRunner = async (argv) => {
    calls.push(argv[0]);
    if (argv[0] === "renew") { renewed = true; return { code: 0, stdout: "" }; }
    return { code: renewed ? 0 : 1, stdout: "" };
  };
  const ctx = { db: migratedDb(), json: (data: unknown, status = 200) => Response.json(data, { status }) } as unknown as AppContext;
  router = createConnectionsRouter(ctx, { run, connectionsFile, requestsFile });
});
afterEach(() => { clearTestKey(); rmSync(dir, { recursive: true, force: true }); });

async function enter(method: string, target: string, opts: { signed?: boolean; headers?: Record<string, string> } = {}): Promise<Response> {
  const req = await personRequest(method, target, { body: method === "GET" ? undefined : {}, headers: opts.headers ?? INTERFACE_MARK, ...(opts.signed ? { key } : {}) });
  const url = new URL(req.url);
  return (await router(req, url, url.pathname, method))!;
}

describe("CONN-05: only the person answers a connection request", () => {
  test("GET lists the pending request with service and account", async () => {
    const body = (await (await enter("GET", "/api/connection-requests")).json()) as { requests: Array<{ service: string; account: string }> };
    expect(body.requests).toEqual([expect.objectContaining({ service: "Service A", account: "account-label" })]);
  });

  for (const answer of ["approve", "refuse"]) {
    test(`${answer}: the interface mark alone and an agent are refused with person_only`, async () => {
      const mark = await enter("POST", `/api/connection-requests/${requestId}/${answer}`);
      expect(mark.status).toBe(403);
      expect(((await mark.json()) as { code: string }).code).toBe("person_only");
      const agent = await enter("POST", `/api/connection-requests/${requestId}/${answer}`, { headers: { ...INTERFACE_MARK, ...DAEMON_TOKEN }, signed: true });
      expect(agent.status).toBe(403);
      expect(calls).toHaveLength(0);
      expect(loadRequests(requestsFile)[0].status).toBe("pending");
    });
  }

  test("approve signed by the person runs the renewal once and closes the request", async () => {
    const res = await enter("POST", `/api/connection-requests/${requestId}/approve`, { signed: true });
    expect(res.status).toBe(200);
    expect(calls.filter((c) => c === "renew")).toHaveLength(1);
    expect(loadRequests(requestsFile)[0].status).toBe("approved");
  });

  test("refuse signed by the person closes the request without renewing", async () => {
    const res = await enter("POST", `/api/connection-requests/${requestId}/refuse`, { signed: true });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(loadRequests(requestsFile)[0].status).toBe("refused");
  });

  test("the answer «other» does not exist any more", async () => {
    const req = await personRequest("POST", `/api/connection-requests/${requestId}/other`, { body: {}, headers: INTERFACE_MARK, key });
    const url = new URL(req.url);
    // No route claims it: the router answers null and the request stays open.
    expect(await router(req, url, url.pathname, "POST")).toBeNull();
    expect(loadRequests(requestsFile)[0].status).toBe("pending");
  });

  test("the Renew button that restores the access closes the pending request", async () => {
    const list = (await (await enter("GET", "/api/connections")).json()) as { connections: Array<{ id: string; checkCommand?: string[] }> };
    // The list never carries the commands.
    expect(list.connections[0].checkCommand).toBeUndefined();
    const res = await enter("POST", `/api/connections/${list.connections[0].id}/renew`);
    expect(res.status).toBe(200);
    expect(loadRequests(requestsFile)[0].status).toBe("resolved-by-recovery");
  });
});
