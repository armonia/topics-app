/**
 * Where the Rust server without Bun answers differently ON PURPOSE: defects of
 * Bun corrected only there. Each case states both answers, so the port cannot
 * drift back and a correction in Bun turns the case red (then both columns say
 * the same and the case moves to a slice with its golden).
 *
 * The server without Bun is `TOPICS_CONTRACT_SERVER_CMD` with
 * `TOPICS_RUST_SOLO=1` in it, as `solo-count.ts` sets it; any other command
 * (Bun, or the front with Bun behind, which forwards these) answers as Bun.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

const solo = (process.env.TOPICS_CONTRACT_SERVER_CMD ?? "").includes("TOPICS_RUST_SOLO=1");
let target: Target;

beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(target.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test("adding a connection, whose commands the server runs, asks for the person", async () => {
  const answer = await post("/api/connections", { name: "Unmarked", checkCommand: ["true"], renewCommand: ["true"] });
  expect(answer.status).toBe(solo ? 403 : 201);
}, 30_000);

test("a pairing is approved once", async () => {
  const asked = (await post("/api/auth/pair/request", {})).body;
  const approve = () => post("/api/auth/pair/approve", { requestId: asked.requestId });
  expect((await approve()).status).toBe(200);
  expect((await approve()).status).toBe(solo ? 404 : 200);
}, 30_000);

test("a person who is not there gets no device", async () => {
  const asked = (await post("/api/auth/pair/request", {})).body;
  const answer = await post("/api/auth/pair/approve", { requestId: asked.requestId, personId: "nobody" });
  expect([answer.status, answer.body.error ?? answer.body.role]).toEqual(solo ? [404, "unknown_person"] : [200, "owner"]);
}, 30_000);
