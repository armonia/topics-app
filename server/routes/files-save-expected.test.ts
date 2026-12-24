/**
 * A save that says which text it started from never goes over someone else's.
 *
 * @covers WINDOW-08
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "../types";
import { createFilesRouter } from "./files";

let root = "";
let file = "";
let router: ReturnType<typeof createFilesRouter>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "files-save-")));
  file = join(root, "appunti.txt");
  writeFileSync(file, "start\n");
  router = createFilesRouter({
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    readJSON: (req: Request) => req.json(),
    resolveProjectPath: (path: string) => path,
    broadcastToAll: () => {},
  } as unknown as AppContext);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function save(body: Record<string, unknown>): Promise<Response> {
  const url = new URL("http://fixture.invalid/api/files/save");
  return (await router(new Request(url, { method: "POST", body: JSON.stringify({ path: file, ...body }) }), url, "/api/files/save", "POST"))!;
}

test("a file changed meanwhile is left as it is, and its text comes back", async () => {
  writeFileSync(file, "agent\n");
  const res = await save({ content: "mine\n", expected: "start\n" });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "file_changed", current: "agent\n" });
  expect(readFileSync(file, "utf8")).toBe("agent\n");
});

test("the file as it was, or already with the same text, is written", async () => {
  expect((await save({ content: "mine\n", expected: "start\n" })).status).toBe(200);
  expect((await save({ content: "mine\n", expected: "start\n" })).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe("mine\n");
});

test("a file that is gone is not made again without a word", async () => {
  rmSync(file);
  const res = await save({ content: "mine\n", expected: "start\n" });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ current: null });
  expect(existsSync(file)).toBe(false);
});

test("a byte order mark is not a change", async () => {
  writeFileSync(file, "\uFEFFstart\n");
  expect((await save({ content: "mine\n", expected: "start\n" })).status).toBe(200);
});

test("reading says which file it really is", async () => {
  const link = join(root, "link.txt");
  symlinkSync(file, link);
  const url = new URL(`http://fixture.invalid/api/files/content?path=${encodeURIComponent(link)}`);
  const res = (await router(new Request(url), url, "/api/files/content", "GET"))!;
  expect(decodeURIComponent(res.headers.get("X-Real-Path")!)).toBe(file);
});
