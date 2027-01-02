/**
 * Two branches that each declare a queue change and add a migration merge with
 * NO merge driver, which is how GitHub merges: it ignores `merge=union`, so a
 * list both branches append to was a conflict there and invisible here.
 *
 * The repo below is a throwaway with no `.gitattributes`, holding the REAL
 * queue-change reader and the REAL migrations manifest.
 *
 * @covers GATE-37
 * @covers SCHEMA-01
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { declaredQueueChanges, QUEUE_CHANGES_DIR, undeclaredDrift } from "../../scripts/ci-queue-changes.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const REAL_FILES = ["scripts/lib/db/migrations-embedded.ts", "scripts/lib/db/migrations-embedded.macro.ts"];

describe("two branches that add to the same lists", () => {
  it("merge without a driver, and the merged tree declares both changes and embeds both migrations", () => {
    const dir = mkdtempSync(join(tmpdir(), "parallel-branches-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      }).toString().trim();
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const commit = (files: Record<string, string>) => {
      for (const [path, text] of Object.entries(files)) write(path, text);
      git("add", "-A");
      git("commit", "-qm", "c");
    };
    try {
      git("init", "-q", "-b", "main");
      for (const path of REAL_FILES) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        cpSync(join(REPO_ROOT, path), join(dir, path));
      }
      commit({
        "runtime/db/migrations/001-base.sql": "CREATE TABLE base (id INTEGER);\n",
        [`${QUEUE_CHANGES_DIR}/README.md`]: "one file per change\n",
      });
      git("update-ref", "refs/remotes/origin/main", "main");

      const branches = [
        { name: "card-a", drift: "merge_group: unit-shard step A changed", sql: "20260101000000-a.sql" },
        // Same second on purpose: the two entries are as close as they can get.
        { name: "card-b", drift: "merge_group: unit-shard step B changed", sql: "20260101000000-b.sql" },
      ];
      for (const b of branches) {
        git("checkout", "-q", "-b", b.name, "main");
        commit({
          [`${QUEUE_CHANGES_DIR}/${b.name}.txt`]: `${b.drift}\n`,
          [`runtime/db/migrations/${b.sql}`]: `CREATE TABLE ${b.name.replace("-", "_")} (id INTEGER);\n`,
        });
      }

      // Throws on exit 1, which is what a conflict answers.
      git("merge-tree", "--write-tree", "card-a", "card-b");

      git("checkout", "-q", "card-a");
      git("merge", "-q", "--no-edit", "card-b");
      expect(undeclaredDrift(branches.map((b) => b.drift), declaredQueueChanges(dir))).toEqual([]);

      const read = Bun.spawnSync([process.execPath, "-e",
        `const { EMBEDDED_MIGRATIONS } = await import(${JSON.stringify(join(dir, REAL_FILES[0]!))});` +
        `console.log(JSON.stringify(EMBEDDED_MIGRATIONS.map((m) => [m.name, m.sql])));`], { cwd: dir });
      const names = ["001-base.sql", ...branches.map((b) => b.sql)];
      expect(JSON.parse(read.stdout.toString())).toEqual(
        names.map((n) => [n, readFileSync(join(dir, "runtime/db/migrations", n), "utf8")]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the repo declares no merge driver that would hide a conflict GitHub reports", () => {
    expect(readFileSync(join(REPO_ROOT, ".gitattributes"), "utf8")).not.toMatch(/^[^#\n]*\smerge=/m);
  });
});
