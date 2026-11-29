/**
 * Un file scritto a mano in server/db/migrations/ senza rigenerare il
 * manifest parte, nel sidecar compilato, senza la colonna nuova — e finora si
 * vedeva solo in CI o in revisione (server/db/migrations-embedded.test.ts),
 * mai prima della consegna: a0b9d7c8 e 6a5acd3e nella stessa giornata.
 *
 * scripts/check-migration-numbers.ts fa ora lo stesso confronto (nome + SQL
 * 1:1) prima della consegna, dentro gates:fast.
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
const daPulire: string[] = [];

afterEach(() => {
  for (const d of daPulire.splice(0)) rmSync(d, { recursive: true, force: true });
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

function regenera(repo: string): void {
  Bun.spawnSync(["bun", "run", join(repo, "scripts", "gen-migrations-manifest.ts")], { cwd: repo });
}

/** A repo con una migration legacy, il manifest vero a posto, e main committato. */
function repoConManifest(): string {
  const dir = mkdtempSync(join(tmpdir(), "migration-drift-"));
  daPulire.push(dir);
  mkdirSync(join(dir, MIGRATIONS_DIR), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, MIGRATIONS_DIR, "001-base.sql"), "CREATE TABLE IF NOT EXISTS t (id INTEGER);\n");
  copyFileSync(join(REPO_ROOT, "scripts", "gen-migrations-manifest.ts"), join(dir, "scripts", "gen-migrations-manifest.ts"));
  regenera(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "main");
  return dir;
}

function eseguiCancello(repo: string): { code: number; out: string } {
  const proc = Bun.spawnSync(["bun", "run", GATE], { cwd: repo, env: { ...process.env, MIGRATION_BASE_REF: "main" } });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe("deriva del manifest embedded", () => {
  it("ROSSO: una migration nuova sul disco senza rigenerare il manifest, col comando che rimedia", () => {
    const repo = repoConManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    const nuova = "20260812050317-colonna-nuova.sql";
    writeFileSync(join(repo, MIGRATIONS_DIR, nuova), "ALTER TABLE t ADD COLUMN colonna_nuova TEXT;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    const { code, out } = eseguiCancello(repo);
    expect(code).toBe(1);
    expect(out).toContain(nuova);
    expect(out).toContain("bun run scripts/gen-migrations-manifest.ts");
  });

  it("VERDE sullo stesso ramo appena il manifest è rigenerato", () => {
    const repo = repoConManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, MIGRATIONS_DIR, "20260812050317-colonna-nuova.sql"), "ALTER TABLE t ADD COLUMN colonna_nuova TEXT;\n");
    regenera(repo);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    expect(eseguiCancello(repo).code).toBe(0);
  });

  it("ROSSO: una migration EDITATA senza rigenerare — la SQL sul disco non è più quella del manifest", () => {
    const repo = repoConManifest();
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, MIGRATIONS_DIR, "001-base.sql"), "CREATE TABLE IF NOT EXISTS t (id INTEGER, extra TEXT);\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "feature");

    const { code, out } = eseguiCancello(repo);
    expect(code).toBe(1);
    expect(out).toContain("001-base.sql");
    expect(out).toContain("gen-migrations-manifest.ts");
  });

  it("un repo senza server/db/migrations-embedded.ts (fixture sintetiche) non ha deriva da controllare", () => {
    const repo = repoConManifest();
    // Rimuove il manifest: come i fixture di migration-number-collision.test.ts, che non lo creano affatto.
    rmSync(join(repo, "server"), { recursive: true, force: true });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "senza manifest");
    expect(eseguiCancello(repo).code).toBe(0);
  });
});
