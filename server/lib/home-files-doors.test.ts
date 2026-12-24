/**
 * The texts Topics keeps while it saves or copies a file of the person have
 * neutral names (`after`, `notes.txt`), and may be the text of an `.env`. No door
 * an agent has may open them without the reviewer: each one is asked here.
 *
 * On a fake home folder, with the files a real interrupted save leaves.
 *
 * @covers HOME-FILE-06
 * @covers PERMPOL-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { closeDatabase } from "../db";
import { executeTool } from "../providers/native/tools";
import { createFilesRouter } from "../routes/files";
import type { AppContext } from "../types";
import { createAppContext } from "../utils";
import { makeCopyFolder } from "./home-files-copies";
import { performHomeOp } from "./home-files-disk";
import { writeHomeText } from "./home-files-save";
import { fixedVerdict } from "./permission-reviewer";

const MARK = "fixture-private-marker";
const envKeys = ["HOME", "DATA_DIR", "TOPICS_DATA_DIR", "APP_DATA_DIR", "TOPICS_HOME", "GATEWAY_TOKEN"] as const;
const previous = new Map<string, string | undefined>();

let base: string;
let home: string;
let ctx: AppContext;
/** The text of an interrupted save, and the one of a copy still going on. */
let kept: string;
let copied: string;

function find(folder: string, name: string): string {
  for (const entry of readdirSync(folder, { recursive: true, encoding: "utf8" })) if (entry.split(/[\\/]/).pop() === name) return join(folder, entry);
  throw new Error(`no ${name} in ${folder}`);
}

beforeAll(() => {
  closeDatabase();
  base = realpathSync(mkdtempSync(join(tmpdir(), "topics-doors-")));
  home = join(base, "home");
  mkdirSync(join(home, "Projects", "shop"), { recursive: true });
  for (const key of envKeys) previous.set(key, process.env[key]);
  Object.assign(process.env, {
    HOME: home, DATA_DIR: join(base, "data"), TOPICS_DATA_DIR: join(base, "state"), APP_DATA_DIR: join(home, ".topics"),
    TOPICS_HOME: join(home, ".topics"), GATEWAY_TOKEN: "isolated-test-placeholder",
  });
  ctx = createAppContext(join(import.meta.dir, "..", ".."));

  // A folder left open by somebody: a save closes it.
  mkdirSync(join(home, ".topics", "unfinished-saves"), { recursive: true });
  chmodSync(join(home, ".topics", "unfinished-saves"), 0o755);
  // Two names, so it is written in place; the disk refuses the new text and then the old one.
  const env = join(home, "Projects", "shop", ".env");
  writeFileSync(env, `SHOP=${MARK}-before\n`);
  linkSync(env, join(home, "Projects", "shop", ".env.twin"));
  const { version } = (performHomeOp("text", [home, env, true]) as { value: { version: string } }).value;
  expect(() => writeHomeText(home, env, env, `SHOP=${MARK}-after\n`, version, () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); })).toThrow("unfinished_save");
  kept = find(join(home, ".topics", "unfinished-saves"), "after");

  copied = join(makeCopyFolder(home, join(home, "Projects", "shop")).aside, "notes.txt");
  writeFileSync(copied, `SHOP=${MARK}-copy\n`);
  symlinkSync(kept, join(home, "Projects", "shop", "plain.txt"));
});
afterAll(() => {
  closeDatabase();
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true });
});

const verdict = (toolName: string, input: Record<string, unknown>, cwd: string): string => fixedVerdict({ toolName, input, cwd })?.verdict ?? "model";

describe("HOME-FILE-06: the texts kept while saving or copying", () => {
  test("reading: the file, by its path, from its own folder or through a link, reaches the reviewer", () => {
    for (const path of [kept, copied]) {
      for (const cwd of [home, join(home, ".topics"), join(home, "Projects", "shop"), dirname(path)]) {
        expect([cwd, verdict("Read", { file_path: path }, cwd)]).toEqual([cwd, "model"]);
        expect([cwd, verdict("Read", { file_path: relative(cwd, path) }, cwd)]).toEqual([cwd, "model"]);
      }
    }
    expect(verdict("Read", { file_path: join(home, "Projects", "shop", "plain.txt") }, home)).toBe("model");
  });

  test("shell: no listed read opens them, from any folder", () => {
    for (const path of [kept, copied]) {
      for (const cwd of [home, join(home, ".topics"), join(home, "Projects", "shop"), dirname(path)]) {
        for (const read of ["cat", "head -5", "grep -n SHOP", "sed -n 1p", "ls -la", "stat"]) {
          const line = `cd ${cwd} && ${read} ${relative(cwd, path)}`;
          expect([line, verdict("Bash", { command: line }, cwd)]).toEqual([line, "model"]);
          expect([read, verdict("mcp__topics__run_command", { command: `${read} ${path}` }, cwd)]).toEqual([read, "model"]);
        }
      }
    }
  });

  test("search: one that starts above them, named or not, reaches the reviewer; one in a project does not", () => {
    for (const root of [home, join(home, ".topics"), dirname(home), dirname(kept)]) {
      expect([root, verdict("Grep", { pattern: "SHOP" }, root)]).toEqual([root, "model"]);
      expect([root, verdict("Grep", { pattern: "SHOP", path: root }, root)]).toEqual([root, "model"]);
    }
    const card = join(home, ".topics", "worktrees", "shop");
    mkdirSync(card, { recursive: true });
    expect(verdict("Grep", { pattern: "SHOP" }, card)).toBe("allow");
    expect(verdict("Grep", { pattern: "SHOP", glob: "*.ts" }, home)).toBe("allow");
  });

  test("listing: their folder reaches the reviewer", () => {
    for (const path of [kept, copied]) {
      expect(verdict("Glob", { pattern: "*", path: dirname(path) }, home)).toBe("model");
      expect(verdict("LS", { path: dirname(path) }, home)).toBe("model");
    }
  });

  test("the native engine working in the home folder neither reads, finds nor lists them", async () => {
    for (const path of [kept, copied, join(home, "Projects", "shop", "plain.txt")]) {
      const read = await executeTool("read_file", { path }, { workspace: home });
      expect([read.isError, read.content.includes(MARK)]).toEqual([true, false]);
    }
    for (const path of [undefined, dirname(kept), dirname(copied)]) {
      const found = await executeTool("grep", { pattern: `${MARK}-(after|copy)|${MARK}-.*`, ...(path ? { path } : {}) }, { workspace: home });
      for (const file of [kept, copied]) expect(found.content).not.toContain(file);
      const listed = await executeTool("glob", { pattern: "**/*", ...(path ? { path } : {}) }, { workspace: home });
      expect(listed.content).not.toMatch(/(^|\/)(after|before|notes\.txt)$/m);
    }
    const project = await executeTool("grep", { pattern: MARK }, { workspace: home });
    expect(project.content).toContain(join("shop", ".env"));
  });

  test("the server's own doors: files, media, and the panel an agent opens a file in", async () => {
    for (const path of [kept, copied]) {
      expect(ctx.resolveSafePath(path)).toBeNull();
      expect(ctx.isPathAllowed(path)).toBe(false);
    }
    // A chat whose project is the home folder.
    ctx.projectStore.create({ name: "Home", slug: "home", path: home });
    const router = createFilesRouter(ctx);
    const get = async (route: string, path: string, more = ""): Promise<string> => {
      const url = new URL(`http://x/api/files/${route}?path=${encodeURIComponent(path)}${more}`);
      return (await router(new Request(url), url, `/api/files/${route}`, "GET"))!.text();
    };
    for (const path of [kept, copied, join(home, "Projects", "shop", "plain.txt")]) expect(await get("content", path)).not.toContain(MARK);
    const found = await get("search", join(home, "Projects", "shop"), `&q=${MARK}`);
    expect(found).not.toContain("notes.txt");
    expect(await get("search", home, `&q=${MARK}`)).not.toContain(`${MARK}-after`);
  });

  test("the page of the files shows them only through the notice", () => {
    for (const path of [kept, copied]) {
      for (const op of ["text", "bytes", "drawable"] as const) expect(performHomeOp(op, [home, path, true])).toMatchObject({ ok: false, code: "secret_file" });
      expect(performHomeOp("copy", [home, path, join(home, "out.txt")])).toMatchObject({ ok: false, code: "topics_secret" });
    }
  });

  test.skipIf(process.platform === "win32")("only the person's own account can enter: folders 0700, files 0600, also where the folder was open", () => {
    const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
    for (let folder = dirname(kept); folder !== join(home, ".topics"); folder = dirname(folder)) expect([folder, mode(folder)]).toEqual([folder, "700"]);
    for (const name of readdirSync(dirname(kept))) expect([name, mode(join(dirname(kept), name))]).toEqual([name, "600"]);
    for (let folder = dirname(copied); folder !== join(home, "Projects", "shop"); folder = dirname(folder)) expect([folder, mode(folder)]).toEqual([folder, "700"]);
  });
});
