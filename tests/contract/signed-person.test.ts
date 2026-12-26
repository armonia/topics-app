/**
 * With the person's key registered, as on a computer in use, the gestures that hand
 * something to the AI want the signature over the very request: the interface mark
 * alone no longer opens them, and a signature of another request opens nothing.
 *
 * @covers KANBAN-RECON-03, KANBAN-RECON-04
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
let target: Target;

/** The `v2` payload of `server/lib/person-signature.ts`. */
function signature(method: string, path: string, body: string): string {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const digest = createHash("sha256").update(body).digest("hex");
  return `${ts}.${nonce}.${sign(null, Buffer.from(`v2\n${method}\n${path}\n${digest}\n${ts}\n${nonce}`), privateKey).toString("base64")}`;
}

async function send(method: string, path: string, body?: unknown, signed?: string | true) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const res = await fetch(target.base + path, {
    method,
    headers: {
      "content-type": "application/json", "x-topics-action-origin": "interface",
      ...(signed ? { "x-topics-person-signature": signed === true ? signature(method, path, text) : signed } : {}),
    },
    body: method === "GET" ? undefined : text,
  });
  const said = await res.text();
  return { status: res.status, body: said.startsWith("{") ? JSON.parse(said) : said };
}

beforeAll(async () => {
  target = await startTarget();
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const home = join(target.home, "../topics-home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "person-key.pub"), `${raw.toString("base64")}\n`);
}, 120_000);
afterAll(async () => { await target?.stop(); }, 60_000);

describe("a registered key", () => {
  test("the board's and the card's choices, the give-back and the review ok take the signature", async () => {
    const made = await send("POST", "/api/boards/contract/tasks", { text: "signed card" });
    const card = `/api/boards/contract/tasks/${made.body.id}`;
    const board = "/api/boards/contract/step-owners";
    const toAi = { step: "work", owner: "ai" };

    // Handing work to a person only tightens: the interface is enough.
    expect((await send("POST", `${card}/take`)).status).toBe(200);
    for (const [method, path, body, code] of [
      ["PUT", board, { step: "approval", owner: "ai" }, 200],
      ["PUT", `${card}/step-owners`, toAi, 200],
      ["POST", `${card}/give-back`, undefined, 200],
      // Accepted as the person's, and then refused for what it is: nothing is delivered.
      ["POST", `${card}/review-ok`, undefined, 409],
    ] as const) {
      const text = body === undefined ? "" : JSON.stringify(body);
      const refused = await send(method, path, body);
      expect([path, refused.status, refused.body.code]).toEqual([path, 403, "person_only"]);
      expect([path, (await send(method, path, body, signature(method, `${path}x`, text))).status]).toEqual([path, 403]);
      const once = signature(method, path, text);
      const accepted = await send(method, path, body, once);
      expect([path, accepted.status, accepted.status === code ? "" : accepted.body]).toEqual([path, code, ""]);
      // The same signature sent again is a copy, not the person.
      expect([path, (await send(method, path, body, once)).status]).toEqual([path, 403]);
    }
    expect((await send("GET", board)).body).toEqual({ choices: {}, autoMerge: true });
  }, 60_000);

  test("a verdict written by the caller is not one", async () => {
    const res = await fetch(`${target.base}/api/boards/contract/step-owners`, {
      method: "PUT", body: JSON.stringify({ step: "review", owner: "ai" }),
      headers: { "content-type": "application/json", "x-topics-action-origin": "interface", "x-topics-internal-person-verdict": "1" },
    });
    expect(res.status).toBe(403);
  });
});
