/**
 * Access defects Bun had and both servers now refuse. They started here as
 * answers only the Rust server gave; main corrected Bun, and they stay as one
 * assertion on whatever server is judged. A correction only the Rust server has
 * goes here with both answers, so the port cannot drift back.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

let target: Target;

beforeAll(async () => { target = await startTarget(); }, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

async function post(path: string, body: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(target.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test("adding a connection, whose commands the server runs, asks for the person", async () => {
  const answer = await post("/api/connections", { name: "Unmarked", checkCommand: ["true"], renewCommand: ["true"] });
  expect(answer.status).toBe(403);
}, 30_000);

test("a pairing is approved once", async () => {
  const asked = (await post("/api/auth/pair/request", {})).body;
  const approve = () => post("/api/auth/pair/approve", { requestId: asked.requestId });
  expect((await approve()).status).toBe(200);
  expect((await approve()).status).toBe(404);
}, 30_000);

test("a person who is not there gets no device", async () => {
  const asked = (await post("/api/auth/pair/request", {})).body;
  const answer = await post("/api/auth/pair/approve", { requestId: asked.requestId, personId: "nobody" });
  expect([answer.status, answer.body.error ?? answer.body.role]).toEqual([404, "unknown_person"]);
}, 30_000);
