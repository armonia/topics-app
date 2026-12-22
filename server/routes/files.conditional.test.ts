/**
 * `GET /api/files` answers 304 to a client that already holds the tree.
 *
 * The listing of this repo is ~1 MB and every open window re-reads it on the
 * watcher's pushes; an unchanged one must not cross the socket nor be parsed.
 *
 * @covers FILE-01
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwatchProjectFiles } from "../file-watcher";
import { invalidateFileTreeCache } from "../lib/file-tree-cache";
import type { AppContext } from "../types";
import { createFilesRouter } from "./files";

let root = "";
let router: ReturnType<typeof createFilesRouter>;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "files-conditional-")));
  writeFileSync(join(root, "one.txt"), "1\n");
  router = createFilesRouter({
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    resolveProjectPath: (path: string) => path,
    broadcastToAll: () => {},
  } as unknown as AppContext);
});

afterEach(() => {
  unwatchProjectFiles(root);
  invalidateFileTreeCache(root);
  rmSync(root, { recursive: true, force: true });
});

async function list(tag?: string): Promise<Response> {
  const url = new URL(`http://fixture.invalid/api/files?path=${encodeURIComponent(root)}&depth=3`);
  const headers: Record<string, string> = tag ? { "If-None-Match": tag } : {};
  return (await router(new Request(url, { headers }), url, "/api/files", "GET"))!;
}

test("the same tree is a 304 without a body, from the cache and after a new walk", async () => {
  const first = await list();
  expect(first.status).toBe(200);
  const tag = first.headers.get("ETag")!;
  expect(tag).toMatch(/^"[^"]+"$/);
  expect((await first.json() as { name: string }[]).map((n) => n.name)).toEqual(["one.txt"]);

  const cached = await list(tag);
  expect(cached.status).toBe(304);
  expect(await cached.text()).toBe("");

  invalidateFileTreeCache(root);
  const walkedAgain = await list(tag);
  expect(walkedAgain.status).toBe(304);
  expect(walkedAgain.headers.get("Cache-Control")).toBe("no-store");
});

test("a changed tree is a 200 with a new ETag", async () => {
  const tag = (await list()).headers.get("ETag")!;
  writeFileSync(join(root, "two.txt"), "2\n");
  invalidateFileTreeCache(root);
  const after = await list(tag);
  expect(after.status).toBe(200);
  expect(after.headers.get("ETag")).not.toBe(tag);
  expect((await after.json() as { name: string }[]).map((n) => n.name)).toEqual(["one.txt", "two.txt"]);
});

test("a client without the tag gets the whole cached tree", async () => {
  await list();
  const again = await list();
  expect(again.status).toBe(200);
  expect(await again.json()).toHaveLength(1);
});
