/**
 * The routes that hand out files refuse the protected places of the shell guard,
 * even inside an open project. Made-up HOME and made-up secrets only.
 * @covers PERMPOL-13
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeDatabase } from "./db";
import { unwatchProjectFiles } from "./file-watcher";
import { createFilesRouter } from "./routes/files";
import { createMediaRouter } from "./routes/media";
import type { RouteHandler } from "./types";
import { createAppContext } from "./utils";

const envKeys = ["HOME", "TOPICS_DATA_DIR", "DATA_DIR", "TOPICS_HOME", "APP_DATA_DIR"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const PROTECTED = [".topics/secrets/entry", ".topics/daemon-state.json", ".topics/session-signing.key", ".ssh/id_fake"];
let home: string;
let files: RouteHandler;
let media: RouteHandler;

beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "topics-protected-routes-")));
  process.env.HOME = home;
  process.env.TOPICS_HOME = join(home, ".topics");
  process.env.TOPICS_DATA_DIR = join(home, "root");
  process.env.DATA_DIR = join(home, "root", "data");
  process.env.APP_DATA_DIR = join(home, "root", "app-data");
  for (const file of [...PROTECTED, ".topics/notes.txt", ".ssh/config"]) {
    mkdirSync(dirname(join(home, file)), { recursive: true });
    writeFileSync(join(home, file), "made-up-marker\n");
  }
  symlinkSync(join(home, ".topics", "secrets", "entry"), join(home, ".topics", "alias.txt"));
  closeDatabase();
  const ctx = createAppContext(join(home, "root"));
  for (const dir of [".topics", ".ssh"]) {
    ctx.db.run("INSERT INTO ui_state (key, value) VALUES (?, ?)", [`protected-${dir}`, JSON.stringify({ id: `project:${join(home, dir)}` })]);
  }
  files = createFilesRouter(ctx);
  media = createMediaRouter(ctx);
});

afterAll(() => {
  unwatchProjectFiles(join(home, ".topics"));
  closeDatabase();
  for (const key of envKeys) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(home, { recursive: true, force: true });
});

async function get(router: RouteHandler, path: string, params: Record<string, string>): Promise<Response> {
  const url = new URL(`http://x${path}?${new URLSearchParams(params)}`);
  return (await router(new Request(url), url, path, "GET"))!;
}

describe("protected places over the API", () => {
  test("file content refuses them, by name and through a link", async () => {
    for (const file of [...PROTECTED, ".topics/alias.txt"]) {
      expect([file, (await get(files, "/api/files/content", { path: join(home, file) })).status]).toEqual([file, 400]);
    }
    for (const file of [".topics/notes.txt", ".ssh/config"]) {
      expect([file, (await get(files, "/api/files/content", { path: `~/${file}` })).status]).toEqual([file, 200]);
    }
  });

  test("media refuses them", async () => {
    for (const file of [...PROTECTED, ".topics/alias.txt"]) {
      expect([file, (await get(media, "/api/media", { path: join(home, file) })).status]).toEqual([file, 403]);
    }
    expect((await get(media, "/api/media", { path: join(home, ".topics/notes.txt") })).status).toBe(200);
  });

  test("file search returns nothing from them", async () => {
    const res = await get(files, "/api/files/search", { q: "made-up-marker", path: join(home, ".topics") });
    const body = (await res.json()) as { results: Array<{ file: string }> };
    expect(body.results.map((r) => r.file)).toEqual(["notes.txt"]);
  });
});
