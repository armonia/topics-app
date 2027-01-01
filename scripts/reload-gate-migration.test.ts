/**
 * Il cancello del hot-reload rifiuta una migration SQL rotta.
 *
 * Il bun build prova l'albero JS, ma le migration SQL non passano di lì.
 * scripts/lib/db/db.ts le applica all'avvio, e una .sql con un errore di sintassi fa
 * morire il boot. Il 17/08: 506 boot falliti in 10 minuti e 38 secondi
 * (01:00:48 → 01:11:26), un tentativo al secondo, senza nessun freno.
 *
 * Questo test lancia il cancello VERO su un repo sintetico con:
 *   A. una migration ROTTA pending → exit 1 (il server vecchio resta su)
 *   B. nessuna migration pending → exit 0
 *   C. una migration VALIDA pending → exit 0
 *   D. nessun DB sul disco → exit 0 (primo avvio, sicuro per definizione)
 *   E. sqlite3 assente → exit 0, dichiarando che il cancello e' spento (meglio un reload)
 *   F. migration ROTTA senza DATA_DIR nell'env → exit 1 (percorso default corretto)
 *   G. a registry past the pipe buffer: an early applied migration stays applied → exit 0
 *
 * Il cancello NON tocca il DB vivo: tutte le prove usano una copia.
  * @covers GATE-04
 */
import { describe, it, expect, afterEach } from "bun:test";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "fs";
import { gitEnv } from "../tests/setup/bun-test-preload";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { Database } from "bun:sqlite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const GATE = join(REPO_ROOT, "scripts", "server-reload-gate.sh");

/**
 * The migration gate reads the registry with the `sqlite3` binary. Where it is
 * missing (the cloud VM, a minimal container) the gate TURNS ITSELF OFF, and says
 * so: A and F, which want exit 1, can only check the declared shutdown there.
 * They used to fail with "received 0" and it looked like a broken gate.
 */
const HA_SQLITE3 = Bun.which("sqlite3") !== null;

// ─── helpers ─────────────────────────────────────────────────────────────────

/** Struttura minima di APP_DIR che soddisfa il cancello. */
function fakeAppDir(opts: {
  migrations?: Array<{ name: string; sql: string; applied?: boolean }>;
  withDb?: boolean;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "gate-test-"));

  // runtime/db/migrations/
  const migsDir = join(dir, "runtime", "db", "migrations");
  mkdirSync(migsDir, { recursive: true });

  // server.ts finto che bun build risolve (albero JS minimale).
  writeFileSync(join(dir, "server.ts"), "export const x = 1;\n");

  // DB finto con schema_migrations.
  if (opts.withDb !== false) {
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const db = new Database(join(dataDir, "topics.db"));
    db.run(`CREATE TABLE schema_migrations (
      version INTEGER NOT NULL,
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);

    db.transaction(() => {
      for (const m of opts.migrations ?? []) {
        writeFileSync(join(migsDir, m.name), m.sql);
        if (m.applied) {
          db.run("INSERT INTO schema_migrations VALUES (1, ?, ?)", [m.name, new Date().toISOString()]);
        }
      }
    })();
    db.close();
  } else {
    // Nessun DB: scrivi solo le migration.
    for (const m of opts.migrations ?? []) {
      writeFileSync(join(migsDir, m.name), m.sql);
    }
  }

  return dir;
}

/**
 * Lancia il cancello vero nel dir fornito.
 *
 * Per default NON inietta DATA_DIR: il cancello deve trovare il DB dal percorso
 * di default (<APP_DIR>/data/topics.db), identico a quello di scripts/lib/db/db.ts.
 * Passa `env.DATA_DIR` esplicitamente solo se vuoi sovrascrivere il default
 * (es. test D che punta a una dir vuota per simulare il primo avvio).
 */
function eseguiCancello(appDir: string, env?: Record<string, string>): { code: number; out: string } {
  // Rimuoviamo DATA_DIR dall'ambiente ereditato: non deve influenzare il default.
  const baseEnv = { ...process.env };
  // Inherited by agents started from the production server: the gate tests set it themselves.
  delete baseEnv["TOPICS_PRODUCTION_CHECK"];
  delete baseEnv["DATA_DIR"];
  delete baseEnv["TOPICS_DATA_DIR"];

  const proc = Bun.spawnSync(["bash", GATE, appDir], {
    env: {
      ...baseEnv,
      ...(env ?? {}),
    },
  });
  return {
    code: proc.exitCode ?? 1,
    out: proc.stdout.toString() + proc.stderr.toString(),
  };
}

/**
 * The gate reads the migrations registry through the `sqlite3` CLI and, by
 * design (case E), lets the reload through when the CLI is missing. A and F
 * need the CLI to see anything: on a machine without it (the cloud VM image)
 * the gate exits 0 for a broken migration, which is what E asserts, so those
 * two are skipped there, and the skip is spelled in the title. CI runners and
 * the Mac have `sqlite3`, where both stay red-capable.
 */
const HAS_SQLITE3 = Bun.which("sqlite3") !== null;

const daPulire: string[] = [];
afterEach(() => {
  for (const d of daPulire.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ─── test ────────────────────────────────────────────────────────────────────

describe("server-reload-gate.sh — cancello migration SQL", () => {
  it.skipIf(!HAS_SQLITE3)("A: migration pending ROTTA → exit 1, non tocca il DB vivo (saltato senza sqlite3)", () => {
    const dir = fakeAppDir({
      migrations: [
        { name: "20260817120000-ok.sql", sql: "SELECT 1;", applied: true },
        { name: "20260817120001-broken.sql", sql: "THIS IS NOT SQL!!!", applied: false },
      ],
    });
    daPulire.push(dir);

    const { code, out } = eseguiCancello(dir);

    if (!HA_SQLITE3) {
      expect(code).toBe(0);
      expect(out).toContain("sqlite3 non trovato");
      return;
    }
    expect(code).toBe(1);
    // dice il nome della migration che ha fallito
    expect(out).toContain("20260817120001-broken.sql");
    // dice che il server vecchio resta su
    expect(out).toContain("server vecchio resta su");
    // il DB vivo NON è stato modificato (la migration rotta non è nel registro)
    const db = new Database(join(dir, "data", "topics.db"), { readonly: true });
    const row = db.query("SELECT name FROM schema_migrations WHERE name = '20260817120001-broken.sql'").get();
    db.close();
    expect(row).toBeNull();
  });

  it("B: nessuna migration pending → exit 0", () => {
    const dir = fakeAppDir({
      migrations: [
        { name: "20260817120000-ok.sql", sql: "SELECT 1;", applied: true },
      ],
    });
    daPulire.push(dir);
    expect(eseguiCancello(dir).code).toBe(0);
  });

  it("C: migration pending VALIDA → exit 0", () => {
    const dir = fakeAppDir({
      migrations: [
        { name: "20260817120000-ok.sql", sql: "SELECT 1;", applied: true },
        { name: "20260817120001-valid.sql", sql: "CREATE TABLE IF NOT EXISTS _gate_probe (id INTEGER PRIMARY KEY);", applied: false },
      ],
    });
    daPulire.push(dir);
    expect(eseguiCancello(dir).code).toBe(0);
  });

  it("D: DB non ancora creato → exit 0 (primo avvio)", () => {
    const dir = fakeAppDir({
      withDb: false,
      migrations: [
        { name: "20260817120001-broken.sql", sql: "THIS IS NOT SQL!!!", applied: false },
      ],
    });
    daPulire.push(dir);
    // DATA_DIR punta a una dir vuota
    const { code } = eseguiCancello(dir, { DATA_DIR: join(dir, "data") });
    expect(code).toBe(0);
  });

  it("E: sqlite3 non trovato → exit 0 (degradazione dichiarata)", () => {
    const dir = fakeAppDir({
      migrations: [
        { name: "20260817120001-broken.sql", sql: "THIS IS NOT SQL!!!", applied: false },
      ],
    });
    daPulire.push(dir);

    /* THE REAL PATH, MINUS `sqlite3`. A mirror, not a hand-written list.
     *
     * Two earlier versions missed the same target in two different ways, and the
     * test stayed green through both:
     *  1. drop `/usr/bin`, keep `/bin`. That hides `sqlite3` on macOS but not on
     *     Ubuntu, where usrmerge makes `/bin` BE `/usr/bin`. Green here, red only
     *     on Linux, which is the failure this commit closes.
     *  2. list the commands the gate uses. The list forgot `cp`, so the gate died
     *     on "impossibile copiare il DB" BEFORE it ever looked for `sqlite3`: it
     *     exited 0 for the wrong reason, and a green test proved nothing.
     *
     * Mirroring the whole PATH and removing exactly one entry has neither
     * weakness: no command can be forgotten, and it does not care how a
     * distribution lays out its directories. */
    const fakeBin = mkdtempSync(join(tmpdir(), "fake-bin-"));
    daPulire.push(fakeBin);
    for (const d of (process.env.PATH ?? "").split(":").filter(Boolean)) {
      let voci: string[];
      try { voci = readdirSync(d); } catch { continue; }
      for (const nome of voci) {
        if (nome === "sqlite3") continue;
        try { symlinkSync(join(d, nome), join(fakeBin, nome)); } catch { /* first one wins, same as PATH */ }
      }
    }
    // THE PRECONDITION IS THE TEST: without it, one `sqlite3` slipping through
    // makes this green while proving nothing, which has already happened twice.
    expect(Bun.which("sqlite3", { PATH: fakeBin })).toBeNull();
    expect(Bun.which("cp", { PATH: fakeBin })).not.toBeNull();

    const fakePath = fakeBin;

    const { code, out } = eseguiCancello(dir, { PATH: fakePath });
    // The gate cannot verify: it does not block (exit 0), and SAYS it is off.
    // Without the message a gate that looks at nothing and one that looked and
    // found everything in order come out the same.
    expect(code).toBe(0);
    expect(out).toContain("sqlite3 non trovato");
  });

  it.skipIf(!HAS_SQLITE3)("F: migration ROTTA senza DATA_DIR → exit 1 (percorso default = APP_DIR/data) (saltato senza sqlite3)", () => {
    // Questo è il caso che falsificava il cancello:
    //   $ echo "CREATE TABEL rotta(" > runtime/db/migrations/29990101000000-prova-rotta.sql
    //   $ bash scripts/server-reload-gate.sh <appdir>
    //   exit=0   ← SBAGLIATO, doveva essere 1
    //
    // La causa: lo script cercava topics.db nella vecchia radice dei dati (non esistente),
    // trovava `if [ ! -f "$DB_PATH" ] → exit 0` e usciva verde senza guardare niente.
    // La correzione: se DATA_DIR non è nell'env, il default è <APP_DIR>/data,
    // identico a scripts/lib/db/db.ts:17 — così il cancello guarda dove guarda il server.
    const dir = fakeAppDir({
      migrations: [
        { name: "20260817120000-ok.sql", sql: "SELECT 1;", applied: true },
        { name: "20260817120001-broken.sql", sql: "CREATE TABEL rotta(", applied: false },
      ],
    });
    daPulire.push(dir);

    // Nessun DATA_DIR: il cancello deve trovare il DB da <APP_DIR>/data/topics.db
    const { code, out } = eseguiCancello(dir);

    if (!HA_SQLITE3) {
      expect(code).toBe(0);
      expect(out).toContain("sqlite3 non trovato");
      return;
    }
    expect(code).toBe(1);
    expect(out).toContain("20260817120001-broken.sql");
    expect(out).toContain("server vecchio resta su");
  });

  it.skipIf(!HAS_SQLITE3)("G: a registry larger than the pipe buffer reads an early applied migration as applied (skipped without sqlite3)", () => {
    // On 24/11 two deploys in a row were refused for "duplicate column": the
    // gate took 002-agent-autonomy.sql, then 031-task-dispatch.sql, for pending.
    // `echo "$APPLIED" | grep -q` under pipefail fails when grep exits on an
    // early match before echo has written everything. Under memory pressure
    // macOS gives the pipe a 4 KB buffer; here the registry itself is past 64 KB.
    // The gate starts processes for every migration, so the size comes from long
    // names, not from many rows: 1500 short ones took 90 s on a loaded runner.
    // Applied, and each fails if applied again: a gate that calls any of them pending goes red.
    const sql = "CREATE TABLE first_table (id INTEGER);";
    const padding = Array.from({ length: 300 }, (_, i) => ({
      name: `2026${String(i).padStart(10, "0")}-${"p".repeat(211)}.sql`,
      sql,
      applied: true,
    }));
    expect(padding.reduce((bytes, m) => bytes + m.name.length + 1, 0)).toBeGreaterThan(64 * 1024);
    const dir = fakeAppDir({
      migrations: [{ name: "001-first.sql", sql, applied: true }, ...padding],
    });
    daPulire.push(dir);
    const db = new Database(join(dir, "data", "topics.db"));
    db.run("CREATE TABLE first_table (id INTEGER)");
    db.close();

    const { code, out } = eseguiCancello(dir);

    expect({ code, out }).toEqual({ code: 0, out: "" });
  });
});

// The fake-server tests above never build the REAL server graph, so a bundle that
// stops being a single output (a `type: "file"` import) went unseen while the
// gate exited 1 on the true tree and the hot reload skipped forever.
describe("server-reload-gate.sh — albero vero", () => {
  it("exit 0 on the real repo root (the real server graph builds to a single output)", () => {
    // Fresh empty DATA_DIR: the migration half finds no DB and exits 0, so the
    // test never reads data/topics.db or the home's fallback. Without the sqlite3
    // CLI (cloud VM) the gate still exits 0 but declares the migration half
    // off on stderr: that one known line is not a build failure, drop it.
    const dataDir = mkdtempSync(join(tmpdir(), "gate-real-data-"));
    daPulire.push(dataDir);

    const { code, out } = eseguiCancello(REPO_ROOT, { DATA_DIR: dataDir });

    const buildOut = out.replace(/^\[reload-gate\] sqlite3 non trovato.*\n/m, "");
    expect({ code, out: buildOut }).toEqual({ code: 0, out: "" });
  }, 30_000);
});

describe("server-reload-gate.sh — il checkout di produzione e' su main", () => {
  // 09/12 22:15: the watcher restarted production on topics/mercurial-orbit,
  // a card branch checked out inside the live checkout.
  const git = (cwd: string, ...args: string[]) =>
    Bun.spawnSync(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", ...args], { env: gitEnv({}) });
  const home = () => { const h = mkdtempSync(join(tmpdir(), "gate-home-")); daPulire.push(h); return h; };
  function repoOn(branch: string | null): string {
    const dir = fakeAppDir({ withDb: false });
    daPulire.push(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "topics.production", "true");
    git(dir, "commit", "-q", "--allow-empty", "-m", "base");
    if (branch && branch !== "main") git(dir, "switch", "-q", "-c", branch);
    else if (!branch)
      git(dir, "switch", "-q", "--detach");
    return dir;
  }

  it("su un ramo di card → exit 1, niente riavvio", () => {
    const { code, out } = eseguiCancello(repoOn("topics/mercurial-orbit"), { HOME: home(), TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" });
    expect(code).toBe(1);
    expect(out).toContain("topics/mercurial-orbit");
  });

  it("HEAD staccato → exit 1", () => {
    expect(eseguiCancello(repoOn(null), { HOME: home(), TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" }).code).toBe(1);
  });

  it("su main → il cancello prosegue", () => {
    const out = eseguiCancello(repoOn("main"), { TOPICS_ALARM_BANNER: "0" }).out;
    expect(out).not.toContain("niente riavvio");
  });

  // Paths post-checkout cannot see: main moved by hand, foreign staging,
  // and a wrong branch left there with uncommitted changes.
  function liveWithOrigin(): string {
    const dir = repoOn("main");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "switch", "-q", "-c", "topics/card");
    git(dir, "commit", "-q", "--allow-empty", "-m", "card work");
    git(dir, "switch", "-q", "main");
    return dir;
  }

  it("main portato con reset --hard su un commit non pubblicato → exit 1 e allarme scritto", () => {
    const dir = liveWithOrigin();
    git(dir, "reset", "-q", "--hard", "topics/card");
    const h = home();
    const { code, out } = eseguiCancello(dir, { HOME: h, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" });
    expect(code).toBe(1);
    expect(out).toContain("non sono su origin/main");
    expect(readFileSync(join(h, ".topics", "logs", "live-checkout-refused.log"), "utf8")).toContain("production refused");
  });

  it("modifiche in staging su main → exit 1", () => {
    const dir = liveWithOrigin();
    writeFileSync(join(dir, "estraneo.ts"), "x");
    git(dir, "add", "estraneo.ts");
    const { code, out } = eseguiCancello(dir, { HOME: home(), TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" });
    expect(code).toBe(1);
    expect(out).toContain("estraneo.ts");
  });

  it("ramo sbagliato con modifiche non committate → exit 1, mai in silenzio", () => {
    const dir = liveWithOrigin();
    git(dir, "switch", "-q", "topics/card");
    writeFileSync(join(dir, "server.ts"), "export const x = 2;\n");
    const h = home();
    const { code } = eseguiCancello(dir, { HOME: h, TOPICS_PORT: "9", TOPICS_ALARM_BANNER: "0" });
    expect(code).toBe(1);
    expect(readFileSync(join(h, ".topics", "logs", "live-checkout-refused.log"), "utf8")).toContain("topics/card");
  });
});
