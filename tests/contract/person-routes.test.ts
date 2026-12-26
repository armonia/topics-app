/**
 * The writing routes the access list reserves to the person refuse, on Bun and
 * on the Rust server alike, a local caller that carries no mark of the person:
 * what an agent or a script on this computer sends.
 *
 * @covers ROUTE-ACCESS-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { INDIRECT_ACCESS, ROUTE_ACCESS } from "../unit/route-access.list";
import { startTarget, type Target } from "./target";

/** One concrete request per door. A route the list declares and none of these reaches is red. */
const DOORS: Array<[method: string, path: string, body: unknown]> = [
  ["POST", "/api/connections", { kind: "github" }],
  ["POST", "/api/connections/github/renew", {}],
  ["DELETE", "/api/connections/github", {}],
  ["POST", "/api/disk-space/entries/npm/clear", {}],
  ["POST", "/api/machine/heat/choice", { choice: "wait" }],
  ["POST", "/api/machine/heat/resume", {}],
  ["POST", "/api/notifications/preferences", { channel: "push" }],
  ["PUT", "/api/notifications/preferences", { channel: "push" }],
  ["POST", "/api/notifications/preferences/push", {}],
  ["PUT", "/api/notifications/preferences/push", {}],
  ["POST", "/api/notifications/test", {}],
  ["PUT", "/api/notifications/test", {}],
  ["POST", "/api/notifications/test/abc/answer", { seen: true }],
  ["PUT", "/api/notifications/test/abc/answer", { seen: true }],
  ["POST", "/api/tool-grants", { pattern: "Bash(ls:*)" }],
  ["POST", "/api/person-key", { publicKey: "x" }],
  ["POST", "/api/person-key/approve", { fingerprint: "0123456789abcdef" }],
  ["POST", "/api/person-key/code", {}],
  ["POST", "/api/person-passkey", {}],
  ["POST", "/api/person-passkey/approve", {}],
  ["POST", "/api/project-links", { from: "a", to: "b" }],
  ["POST", "/api/boards/contract/tasks/:card/give-back", {}],
  ["POST", "/api/boards/contract/tasks/:card/review-ok", {}],
  ["POST", "/api/boards/contract/tasks/:card/take", {}],
  ["PUT", "/api/boards/contract/step-owners", { step: "approval", owner: "ai" }],
  ["PUT", "/api/boards/contract/tasks/:card/step-owners", { step: "approval", owner: "ai" }],
  ["POST", "/api/usage/weekly-budgets/nobody/continue", {}],
  ["POST", "/api/home-files/unlock", {}],
  ["POST", "/api/home-files/lock", {}],
];

/** Methods the reading of the sources lists (it errs toward saying more) and no handler serves. */
const NO_HANDLER = new Set([
  "POST /api/notifications/preferences", "PUT /api/notifications/preferences", "POST /api/notifications/preferences/push",
  "PUT /api/notifications/test", "PUT /api/notifications/test/abc/answer",
]);

/**
 * Routes the Rust server does not have yet. It may answer 404 or 501 there, which writes
 * nothing either. Once one is served it has to answer 403 like the rest.
 */
const NOT_PORTED = /^\/api\/(machine\/heat\/|home-files\/|boards\/[^/]+\/(step-owners|tasks\/[^/]+\/(step-owners|give-back|review-ok|take)))/;
const rust = Boolean(process.env.TOPICS_CONTRACT_SERVER_CMD);

/** Does `key` (`<METHOD> <path as the router tests it>`) name this request? */
function names(key: string, method: string, path: string): boolean {
  const space = key.indexOf(" ");
  const [wanted, pattern] = [key.slice(0, space), key.slice(space + 1)];
  if (wanted !== "ANY" && wanted !== method) return false;
  if (pattern.startsWith("/^")) return new RegExp(pattern.slice(1, pattern.lastIndexOf("/"))).test(path);
  return new RegExp(`^${pattern.replace(/:\w+/g, "[^/]+")}$`).test(path);
}

let target: Target;
/** A real card: on one that does not exist a route may answer 404 before it asks who is calling. */
let card = "";
beforeAll(async () => {
  target = await startTarget();
  const made = await fetch(`${target.base}/api/boards/contract/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "contract card" }) });
  const body = await made.json() as { id?: string; task?: { id: string } };
  card = body.task?.id ?? body.id!;
  expect(card).toBeTruthy();
}, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

describe("a door of the person", () => {
  test("every route declared the person's is probed below", () => {
    const declared = [
      ...Object.entries(ROUTE_ACCESS).filter(([, caller]) => caller === "person").map(([key]) => key),
      ...Object.values(INDIRECT_ACCESS).filter(([caller]) => caller === "person").map(([, note]) => note.split(",")[0]!),
    ];
    expect(declared.filter((key) => !DOORS.some(([method, path]) => names(key, method, path)))).toEqual([]);
  });

  test.each(DOORS)("%s %s refuses an unmarked local caller", async (method, path, body) => {
    const res = await fetch(target.base + path.replace(":card", card), {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const said = await res.text();
    const nothingThere = NO_HANDLER.has(`${method} ${path}`) ? [404] : rust && NOT_PORTED.test(path) ? [404, 501] : [];
    expect([403, ...nothingThere], `${res.status} ${said.slice(0, 300)}`).toContain(res.status);
  });
});
