/**
 * The routes that hand out files refuse the protected places of the shell guard,
 * even inside an open project. Made-up HOME and made-up secrets only.
 * @covers PERMPOL-13
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../tests/setup/bun-test-preload";
import { closeDatabase } from "./db";
import { unwatchProjectFiles } from "./file-watcher";
import { createFilesRouter } from "./routes/files";
import { createMediaRouter } from "./routes/media";
import { assembleTopicContext } from "./context/assemble";
import { checkUploadPath } from "./lib/upload-allowlist";
import type { AppContext, RouteHandler, Topic } from "./types";
import { createAppContext } from "./utils";

const envKeys = ["HOME", "TOPICS_DATA_DIR", "DATA_DIR", "TOPICS_HOME", "APP_DATA_DIR"] as const;
const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const PROTECTED = [".topics/secrets/entry", ".topics/daemon-state.json", ".topics/session-signing.key", ".ssh/id_fake"];
let home: string;
let files: RouteHandler;
let media: RouteHandler;
let ctx: AppContext;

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
  ctx = createAppContext(join(home, "root"));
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

async function post(path: string, body: unknown): Promise<number> {
  const url = new URL(`http://x${path}`);
  return (await files(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, path, "POST"))!.status;
}

describe("the other doors to the same files", () => {
  test("a folder with something protected inside is not copied, moved or renamed", async () => {
    const from = join(home, ".topics");
    const to = join(home, ".topics", "elsewhere");
    expect(await post("/api/files/copy", { from, to })).toBe(400);
    expect(await post("/api/files/move", { from, to: join(home, ".ssh", "moved") })).toBe(400);
    expect(await post("/api/files/rename", { oldPath: from, newPath: join(home, ".ssh", "moved") })).toBe(400);
    expect(await post("/api/files/copy", { from: join(from, "notes.txt"), to: join(from, "copy.txt") })).toBe(200);
  });

  test("git does not print them, by name or through a pathspec", async () => {
    const repo = join(home, ".topics");
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: gitEnv() });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "made up");
    writeFileSync(join(repo, "secrets", "entry"), "made-up-marker changed\n");
    writeFileSync(join(repo, "notes.txt"), "made-up-marker changed\n");
    for (const route of ["/api/git/show", "/api/git/diff"]) {
      for (const file of ["secrets/entry", "secrets", "."]) {
        expect([route, file, (await get(files, route, { path: repo, file })).status]).toEqual([route, file, 400]);
      }
      const glob = await get(files, route, { path: repo, file: ":(glob)**" });
      expect(await glob.text()).not.toContain("made-up-marker");
      expect((await get(files, route, { path: repo, file: "notes.txt" })).status).toBe(200);
    }
  });

  test("the browser does not upload them and the context does not carry them", async () => {
    const secret = join(home, ".topics", "secrets", "entry");
    const plain = join(home, ".topics", "notes.txt");
    expect(checkUploadPath(secret, [home]).ok).toBe(false);
    expect(checkUploadPath(plain, [home]).ok).toBe(true);
    const topic = { id: "t", name: "t", contextFiles: [secret, plain] } as unknown as Topic;
    const envelope = assembleTopicContext({ ...ctx, getTopicBySessionKey: () => topic }, { sessionKey: "topic:t", providerName: "claude-code" });
    const blocks = envelope.systemBlocks.filter((b) => b.category === "file");
    expect(blocks.map((b) => b.sourceUri)).toEqual([plain]);
  });
});
