/**
 * A chat's folder occupied by something that is not a checkout: the resume still
 * gets a checkout there, nothing is deleted and nothing is nested.
 *
 * @covers GITISO-02
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { claimNativeChat } from "../../services/native-chat-lock";
import { scratchId } from "../../services/worktree-scratch";
import { ensureIsolatedWorkspace, isolatedPathFor } from "./production-isolation";

const base = realpathSync(mkdtempSync(join(tmpdir(), "prod-occupied-")));
const remote = join(base, "remote.git");
const prod = join(base, "prod");
const root = join(base, "worktrees");
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv({}) });
  return new TextDecoder().decode(r.stdout).trim();
};
Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", remote], { env: gitEnv({}) });
mkdirSync(prod);
git(prod, "init", "-q", "-b", "main");
writeFileSync(join(prod, "a.txt"), "one\n");
git(prod, "add", "a.txt");
git(prod, "commit", "-q", "-m", "base");
git(prod, "remote", "add", "origin", remote);
git(prod, "push", "-q", "origin", "main");
git(prod, "fetch", "-q", "origin");
afterAll(() => rmSync(base, { recursive: true, force: true }));

const folderOf = (key: string) => isolatedPathFor(prod, key, prod, root)!;
const resume = (key: string) => ensureIsolatedWorkspace(prod, key, prod, { root });

function dirty(ws: string): void {
  writeFileSync(join(ws, "a.txt"), "unsaved\n");
  writeFileSync(join(ws, "notes.md"), "mine");
}
function expectWork(ws: string): void {
  expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("unsaved\n");
  expect(readFileSync(join(ws, "notes.md"), "utf8")).toBe("mine");
  expect(git(ws, "status", "--porcelain").split("\n").length).toBe(2);
  expect(git(prod, "worktree", "list")).toContain(`${ws} `);
}

describe("a chat folder occupied by something else", () => {
  test("retired agent resumed: its own checkout, the nested dirty one intact at home", async () => {
    const path = folderOf("topic:retired");
    const otherHome = folderOf("topic:other");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".keep"), "folder recreated after a removal");
    const nested = join(path, scratchId("topic:other"));
    git(prod, "worktree", "add", "-q", "--detach", nested, "main");
    dirty(nested);

    expect(await resume("topic:retired")).toBe(path);
    expect(git(path, "rev-parse", "--show-toplevel")).toBe(path);
    expect(existsSync(nested)).toBe(false);
    expectWork(otherHome);
    expect(readFileSync(join(`${path}.aside-1`, ".keep"), "utf8")).toContain("recreated");
    expect(await resume("topic:other")).toBe(otherHome);
    expectWork(otherHome);
  });

  test("the nested checkout's home was made again: it goes beside it, both kept", async () => {
    const otherHome = (await resume("topic:remade"))!;
    const path = folderOf("topic:second");
    mkdirSync(path, { recursive: true });
    const nested = join(path, scratchId("topic:remade"));
    git(prod, "worktree", "add", "-q", "--detach", "-f", nested, "main");
    dirty(nested);

    expect(await resume("topic:second")).toBe(path);
    expectWork(`${otherHome}.aside-1`);
    expect(git(otherHome, "status", "--porcelain")).toBe("");
  });

  test("a checkout made by hand inside goes aside with the folder and stays usable", async () => {
    const path = folderOf("topic:hand");
    mkdirSync(path, { recursive: true });
    git(prod, "worktree", "add", "-q", "--detach", join(path, "by-hand"), "main");
    dirty(join(path, "by-hand"));

    expect(await resume("topic:hand")).toBe(path);
    expectWork(join(`${path}.aside-1`, "by-hand"));
  });

  test("an empty folder and an idle checkout to take over: nothing ends up inside", async () => {
    const idle = (await resume("topic:idle"))!;
    const t = (Date.now() - 5 * 3_600_000) / 1000;
    for (const n of readdirSync(idle)) if (statSync(join(idle, n)).isFile()) utimesSync(join(idle, n), t, t);
    claimNativeChat(scratchId("topic:idle"), Date.now() - 5 * 3_600_000);
    const path = folderOf("topic:empty");
    mkdirSync(path, { recursive: true });

    expect(await resume("topic:empty")).toBe(path);
    expect(git(path, "rev-parse", "--show-toplevel")).toBe(path);
    expect(readdirSync(path).sort()).toEqual([".git", "a.txt"]);
  });
});
