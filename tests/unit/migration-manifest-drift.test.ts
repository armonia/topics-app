/**
 * A file written by hand in server/db/migrations/ without regenerating the
 * manifest ships, in the compiled sidecar, without the new column — and
 * until now that only showed up in CI or in review
 * (server/db/migrations-embedded.test.ts), never before delivery: a0b9d7c8
 * and 6a5acd3e on the same day.
 *
 * scripts/check-migration-numbers.ts now runs the same comparison (name +
 * SQL, 1:1) before delivery, inside gates:fast.
 * @covers SCHEMA-05
 */
import { describe, expect, it, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { MIGRATIONS_DIR } from "../../scripts/check-migration-numbers";

const REPO_ROOT = join(import.meta.dir, "../..");
const GATE = join(REPO_ROOT, "scripts", "check-migration-numbers.ts");
const toClean: string[] = [];

afterEach(() => {
  for (const d of toClean.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    },
  }).toString();
}

function regenerate(repo: string): void {
  Bun.spawnSync(["bun", "run", join(repo, "scripts", "gen-migrations-manifest.ts")], { cwd: repo });
}

/** A repo with a legacy migration, a matching manifest, and main committed. */
function repoWithManifest(): string {
  const dir = mkdtempSync(join(tmpdir(), "migration-drift-"));
  toClean.push(dir);
  mkdirSync(join(dir, MIGRATIONS_DIR), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, MIGRATIONS_DIR, "001-base.sql"), "CREATE TABLE IF NOT EXISTS t (id INTEGER);\n");
  copyFileSync(join(REPO_ROOT, "scripts", "gen-migrations-manifest.ts"), join(dir, "scripts", "gen-migrations-manifest.ts"));
  regenerate(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "main");
  return dir;
}

function runGate(repo: string, env: Record<string, string> = { MIGRATION_BASE_REF: "main" }): { code: number; out: string } {
  const proc = Bun.spawnSync(["bun", "run", GATE], { cwd: repo, env: { ...process.env, ...env } });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe("embedded manifest drift", () => {
  it("RED: a new file on disk without regenerating the manifest, with the fix command in the message", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    const newFile = "20260812050317-new-column.sql";
    writeFileSync(join(repo, MIGRATIONS_DIR, newFile), "ALTER TABLE t ADD COLUMN new_column TEXT;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    const { code, out } = runGate(repo);
    expect(code).toBe(1);
    expect(out).toContain(newFile);
    expect(out).toContain("bun run scripts/gen-migrations-manifest.ts");
  });

  it("GREEN on the same branch once the manifest is regenerated", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, MIGRATIONS_DIR, "20260812050317-new-column.sql"), "ALTER TABLE t ADD COLUMN new_column TEXT;\n");
    regenerate(repo);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    expect(runGate(repo).code).toBe(0);
  });

  it("RED: an EDITED migration without regenerating — the SQL on disk no longer matches the manifest", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, MIGRATIONS_DIR, "001-base.sql"), "CREATE TABLE IF NOT EXISTS t (id INTEGER, extra TEXT);\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    const { code, out } = runGate(repo);
    expect(code).toBe(1);
    expect(out).toContain("001-base.sql");
    expect(out).toContain("gen-migrations-manifest.ts");
  });

  it("RED: a file removed from disk but still in the manifest, with the fix command in the message", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    git(repo, "rm", "-q", join(MIGRATIONS_DIR, "001-base.sql"));
    git(repo, "commit", "-qm", "feature");

    const { code, out } = runGate(repo);
    expect(code).toBe(1);
    expect(out).toContain("001-base.sql");
    expect(out).toContain("bun run scripts/gen-migrations-manifest.ts");
  });

  it("a repo without server/db/migrations-embedded.ts (synthetic fixtures) has no drift to check", () => {
    const repo = repoWithManifest();
    // Removes the manifest: same as the fixtures in migration-number-collision.test.ts, which never create one.
    rmSync(join(repo, "server"), { recursive: true, force: true });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "no manifest");
    expect(runGate(repo).code).toBe(0);
  });

  it("drift still fails with a clean manifest and no base ref to resolve (shallow CI clone)", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    const newFile = "20260812050317-new-column.sql";
    writeFileSync(join(repo, MIGRATIONS_DIR, newFile), "ALTER TABLE t ADD COLUMN new_column TEXT;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    const { code, out } = runGate(repo, { MIGRATION_BASE_REF: "no-such-ref" });
    expect(code).toBe(1);
    expect(out).toContain(newFile);
    expect(out).toContain("bun run scripts/gen-migrations-manifest.ts");
  });

  it("passes with no base ref to resolve when the manifest is clean (shallow CI clone)", () => {
    const repo = repoWithManifest();
    git(repo, "checkout", "-q", "-b", "feature");

    expect(runGate(repo, { MIGRATION_BASE_REF: "no-such-ref" }).code).toBe(0);
  });
});
