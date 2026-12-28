/**
 * The placement triage and the several blockers of a card. Only the Rust server
 * has them, so no golden can be recorded from Bun: both answers are written
 * here. The triage routes are those of the server without Bun, which is the one
 * production starts; with Bun behind they are not there.
 *
 * @covers RUSTSRV-01 KANBAN-VERSIONS-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTarget, type Target } from "./target";

const board = "/api/boards/contract";
let target: Target;
let rust = false;

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(target.base + path, {
    method,
    headers: { "content-type": "application/json", "x-topics-action-origin": "interface" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text };
}

const card = async (title: string, extra: Record<string, unknown> = {}) => {
  const made = await call("POST", `${board}/tasks`, { text: title, allow_duplicate: true, ...extra });
  return made.body.task ?? made.body;
};

beforeAll(async () => {
  target = await startTarget();
  await call("PATCH", "/api/all-boards/settings", { autoDispatch: false });
  rust = (await call("GET", `${board}/triage`)).body?.modes !== undefined;
}, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

test("the server without Bun serves the triage", () => {
  if ((process.env.TOPICS_CONTRACT_SERVER_CMD ?? "").includes('"TOPICS_RUST_SOLO=1"')) expect(rust).toBe(true);
});

test("a new board proposes everything, and the workflow sets one choice at a time", async () => {
  if (!rust) return;
  const list = await call("GET", `${board}/triage`);
  expect(list.body.items).toEqual([]);
  expect(list.body.modes).toEqual({ version: "propose", branch: "propose", dependency: "propose", duplicate: "propose", newVersion: "propose", closeVersion: "propose", moveDate: "propose" });
  expect((await call("PUT", `${board}/workflow`, { triage: { version: "off" } })).status).toBe(200);
  expect((await call("GET", `${board}/triage`)).body.modes).toMatchObject({ version: "off", branch: "propose" });
  expect((await call("PUT", `${board}/workflow`, { triage: { version: "sometimes" } })).status).toBe(400);
  expect((await call("PUT", `${board}/workflow`, { triage: { version: null } })).status).toBe(200);
  expect((await call("GET", `${board}/triage`)).body.modes).toMatchObject({ version: "propose" });
}, 30_000);

test("a decision that is not there, an action that is not one, a dry run of an empty board", async () => {
  if (!rust) return;
  for (const action of ["accept", "reject", "undo"]) {
    const answer = await call("POST", `${board}/triage/nothing/${action}`, {});
    expect([action, answer.status, answer.body.code]).toEqual([action, 404, "not_found"]);
  }
  expect((await call("POST", `${board}/triage/nothing/forget`, {})).status).toBe(404);
  const run = await call("POST", "/api/boards/empty/triage/run", { dryRun: true });
  expect(run.body).toEqual({ dryRun: true, decisions: [], openWithoutVersion: 0, stoppedMoved: 0 });
}, 30_000);

test("a card waits for several cards, and a ring is refused", async () => {
  const first = await card("First blocker");
  const second = await card("Second blocker");
  const waits = await card("Waits for both", { blockedByTaskIds: [first.id, second.id] });
  if (!rust) {
    // Bun knows one blocker, under its own key: the list is ignored.
    expect([waits.blockedByTaskId, waits.blockers]).toEqual([null, undefined]);
    return;
  }
  expect(waits.blockedByTaskId).toBe(first.id);
  expect(waits.blockers.map((b: { id: string }) => b.id).sort()).toEqual([first.id, second.id].sort());
  const ring = await call("PATCH", `${board}/tasks/${second.id}`, { blockedByTaskIds: [waits.id] });
  expect(ring.status).toBeGreaterThanOrEqual(400);
  expect(ring.status).toBeLessThan(500);
  const one = await call("PATCH", `${board}/tasks/${waits.id}`, { blockedByTaskId: second.id });
  expect((one.body.task ?? one.body).blockers.map((b: { id: string }) => b.id)).toEqual([second.id]);
}, 30_000);
