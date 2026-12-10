/**
 * @covers CLITRANS-01
 */
import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVision } from "./vision";

const KEY = process.env.MOONDREAM_API_KEY;
const realFetch = globalThis.fetch;
afterEach(() => {
  if (KEY === undefined) delete process.env.MOONDREAM_API_KEY;
  else process.env.MOONDREAM_API_KEY = KEY;
  globalThis.fetch = realFetch;
});

describe("topics vision", () => {
  test("without a file it prints usage and exits 2", async () => {
    expect((await runVision([])).code).toBe(2);
  });

  test("a missing file exits 1", async () => {
    expect((await runVision(["/nonexistent/x.png"])).code).toBe(1);
  });

  test("without a key it fails with an actionable message", async () => {
    delete process.env.MOONDREAM_API_KEY;
    const f = join(mkdtempSync(join(tmpdir(), "vis-")), "a.png");
    writeFileSync(f, "x");
    const r = await runVision([f, "what is it?"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("MOONDREAM_API_KEY");
  });

  test("a question goes to the query endpoint and the answer is printed", async () => {
    process.env.MOONDREAM_API_KEY = "k";
    let url = "";
    globalThis.fetch = (async (u: string) => {
      url = String(u);
      return new Response(JSON.stringify({ answer: "a cat" }), { status: 200 });
    }) as unknown as typeof fetch;
    const f = join(mkdtempSync(join(tmpdir(), "vis-")), "a.png");
    writeFileSync(f, "x");
    const r = await runVision([f, "what is it?"]);
    expect(url).toContain("/v1/query");
    expect(r).toEqual({ code: 0, out: "a cat" });
  });
});
