/**
 * @covers RUSTSRV-13
 *
 * The key of the Rust program covers the migrations wherever a commit keeps them: under server/, or under
 * runtime/ once they moved. A supervisor that reads only the old place refuses the program of the new commit
 * and goes back to the Bun server, so both places have to answer, and a changed migration has to change the key.
 *
 * @covers RUSTSRV-11
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = mkdtempSync(join(tmpdir(), "program-key-"));
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const run = (...cmd: string[]) => {
  const out = Bun.spawnSync(cmd, { cwd: repo });
  return { code: out.exitCode, text: out.stdout.toString().trim() };
};
const put = (path: string, text: string) => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const key = () => {
  run("git", "add", "-A");
  run("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x", "--no-verify");
  return run("bash", join(import.meta.dir, "../../scripts/server-program-key.sh"), repo);
};

test("the key follows the migrations in the old place and in the new one", () => {
  run("git", "init", "-q");
  put("native/a.rs", "a");
  put("server-rs/b.rs", "b");
  expect(key().code).toBe(1);

  put("server/db/migrations/001.sql", "one");
  const old = key();
  expect(old.code).toBe(0);
  put("server/db/migrations/002.sql", "two");
  expect(key().text).not.toBe(old.text);

  // The move: the files go to runtime/, a link stays where they were.
  rmSync(join(repo, "server/db/migrations"), { recursive: true });
  put("runtime/db/migrations/001.sql", "one");
  symlinkSync("../../runtime/db/migrations", join(repo, "server/db/migrations"));
  const moved = key();
  expect(moved).toEqual({ code: 0, text: old.text });
  put("runtime/db/migrations/002.sql", "two");
  expect(key().text).not.toBe(moved.text);
});
