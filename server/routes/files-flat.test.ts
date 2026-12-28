/**
 * `GET /api/files/flat` on a git checkout larger than the cap the client asks
 * for (20,000): every tracked file is listed, no ignored folder is read, and a
 * list that was cut says so.
 *
 * @covers FILE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFilesRouter } from "./files";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const root = realpathSync(mkdtempSync(join(tmpdir(), "flat-git-")));
const TRACKED = [".gitignore", "server.ts", "server/routes/chat.ts", "shared/board.ts", "build/tracked.ts"];

function write(path: string, content = ""): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const git = (...args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { env: gitEnv() });

beforeAll(() => {
  git("init", "-q");
  // A nested rule, as `public/assets/`: a match on entry names alone misses it.
  write(".gitignore", "public/assets/\n");
  for (const path of TRACKED.slice(1)) write(path);
  git("add", "-f", ...TRACKED);
  for (let i = 0; i < 20_500; i++) write(`public/assets/${i}.js`);
  write("notes/new.md");
  write("public/logo.svg");
  // A repo inside the folder, known to the outer one only as a directory.
  write("vendor/lib/own.ts");
  Bun.spawnSync(["git", "-C", join(root, "vendor/lib"), "init", "-q"], { env: gitEnv() });
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function flat(maxFiles: number): Promise<{ files: string[]; truncated?: boolean }> {
  const router = createFilesRouter({
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    errorResponse: (status: number, msg: string) => new Response(JSON.stringify({ error: msg }), { status }),
    resolveProjectPath: (p: string) => p,
  } as never);
  const url = new URL(`http://x/api/files/flat?path=${encodeURIComponent(root)}&maxFiles=${maxFiles}`);
  const res = await router(new Request(url), url, "/api/files/flat", "GET");
  return (await res!.json()) as { files: string[]; truncated?: boolean };
}

describe("flat file list of a checkout", () => {
  test("tracked and new files are listed, the ignored folder never, and the list is whole", async () => {
    const { files, truncated } = await flat(20_000);
    expect([...files].sort()).toEqual([...TRACKED, "notes/new.md", "public/logo.svg", "vendor/lib/own.ts"].sort());
    expect(truncated).toBeUndefined();
  }, 60_000);

  test("past the cap the tracked files stay and the answer says it was cut", async () => {
    const { files, truncated } = await flat(TRACKED.length);
    expect([...files].sort()).toEqual([...TRACKED].sort());
    expect(truncated).toBe(true);
  }, 60_000);
});
