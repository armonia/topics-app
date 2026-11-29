#!/usr/bin/env bun
/**
 * scripts/check-migration-numbers.ts — due cancelli sullo stesso file.
 *
 *   A. Nessun numero rivendicato da due NOMI diversi.
 *   B. Ogni migration NUOVA usa il prefisso timestamp, non un contatore.
 *
 * B è la cura, A è la rete. Il contatore ha fallito quattro volte in due
 * giorni: il 10/08 due `089` (`089-retirements.sql` e
 * `089-project-org-incognito.sql`), e nella notte dell'11-12/08 altre tre di
 * fila (097, 100, 101). Nessuno dei rami poteva accorgersene, perché il numero
 * si sceglie alla NASCITA della migration e si verifica all'ATTERRAGGIO, e in
 * mezzo passano ore in cui le altre card atterrano. Con sei agenti in parallelo
 * è l'esito normale, non la distrazione di qualcuno.
 *
 * Da qui in avanti il prefisso è un timestamp UTC `YYYYMMDDHHMMSS` che nessuno
 * deve contendere a nessuno (`bun run migration:new <slug>`, vedi
 * scripts/new-migration.ts per il perché delle sole cifre). A resta perché B
 * copre solo ciò che nasce da qui in avanti: un file scritto a mano, o due
 * timestamp nello stesso secondo, li prende ancora A.
 *
 * Il confronto è fra `server/db/migrations/` sul branch e la base (`main` di
 * default). Le migration già sulla base sono APPLICATE sui database vivi:
 * non si rinominano, e infatti nessuno dei due cancelli le guarda.
 *
 * La seconda rete sta a valle, nel runner (`server/db.ts`): il registro
 * `schema_migrations` è indicizzato per NOME file, quindi due migration con lo
 * stesso numero si applicano comunque entrambe, in ordine (numero, nome). Prima
 * il registro era indicizzato per numero e la seconda `089` sarebbe stata
 * saltata in SILENZIO — il codice che presupponeva quelle colonne landava lo
 * stesso e si rompeva in produzione. Questo cancello e quel registro sono due
 * strati dello stesso problema: qui si evita l'ambiguità, lì si evita il danno.
 *
 * La REGOLA (quali nomi si contendono un numero) non vive qui: sta in
 * shared/migration-numbers.ts, perché la stessa domanda se la fa anche il land
 * un attimo prima di pubblicare un ramo. Qui restano la lettura dal repo e il
 * modo di dirlo a chi legge. Due copie della regola hanno già divergiuto una
 * volta, e la copia sbagliata rifiutava ogni land.
 *
 * Uso:
 *   bun run check:migrations                            # confronta con `main`
 *   MIGRATION_BASE_REF=origin/main bun run scripts/…    # base esplicita
 *
 * When the base is not resolvable (a shallow clone with no `main` fetched
 * yet, like gates:fast in CI before the fetch), the number checks cannot
 * run and the gate says so instead of passing green by accident (b8092abe).
 * Disk-vs-manifest drift does not depend on the base, so it still turns the
 * gate RED without a resolved base.
 */
import { execFileSync } from "child_process";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { MIGRATIONS_DIR, findNumberCollisions, legacyNumbered, migrationFileNames } from "../shared/migration-numbers";

// La regola sta in shared/, i suoi nomi restano importabili da qui: i test del
// cancello (tests/unit/migration-*.test.ts) chiedono la regola allo stesso
// modulo che la ESEGUE, così una divergenza fra i due non può passare verde.
export { MIGRATIONS_DIR, findNumberCollisions, legacyNumbered, migrationFileNames };

// ── Drift against the embedded manifest ─────────────────────────────────────
//
// The same comparison as server/db/migrations-embedded.test.ts (name + SQL
// 1:1), but here before delivery instead of only in CI/review: a file written
// by hand in server/db/migrations/ without regenerating the manifest ships in
// the compiled sidecar without the new column (a0b9d7c8, 6a5acd3e).

export interface DiskMigration {
  name: string;
  sql: string;
}

/** The actual content of the migration files on disk (not just the names). */
export function diskMigrationContents(repoRoot: string): DiskMigration[] {
  const dir = join(repoRoot, MIGRATIONS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+-.+\.sql$/.test(f))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf-8") }));
}

/**
 * The manifest is loaded through a DYNAMIC import, by path inside repoRoot: a
 * test repo without `server/db/` (the synthetic git fixtures in this file's
 * tests) does not have one, so there is no drift to check — not a static
 * import bound to THIS script's own location, which would always read the
 * real manifest even when comparing against a fake repo.
 */
export async function loadEmbeddedMigrations(repoRoot: string): Promise<{ name: string; sql: string }[] | null> {
  const manifestPath = join(repoRoot, "server/db/migrations-embedded.ts");
  if (!existsSync(manifestPath)) return null;
  const mod = await import(manifestPath);
  return mod.EMBEDDED_MIGRATIONS;
}

/** Human-readable lines for every mismatch between disk and EMBEDDED_MIGRATIONS. */
export function manifestDrift(disk: DiskMigration[], embedded: { name: string; sql: string }[]): string[] {
  const embeddedByName = new Map(embedded.map((m) => [m.name, m.sql]));
  const diskByName = new Map(disk.map((m) => [m.name, m.sql]));
  const problems: string[] = [];

  for (const [name, sql] of diskByName) {
    const manifestSql = embeddedByName.get(name);
    if (manifestSql === undefined) problems.push(`${name}: on disk but missing from the manifest`);
    else if (manifestSql !== sql) problems.push(`${name}: manifest SQL differs from disk`);
  }
  for (const name of embeddedByName.keys()) {
    if (!diskByName.has(name)) problems.push(`${name}: in the manifest but missing on disk`);
  }
  return problems;
}

// ── Lettura dal repo ────────────────────────────────────────────────────────

function git(repoRoot: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

/** I file migration TRACCIATI nel working tree (gli scratch non tracciati non contano). */
export function branchMigrations(repoRoot: string): string[] {
  return git(repoRoot, ["ls-files", "-z", "--", MIGRATIONS_DIR]).split("\0").filter(Boolean);
}

/** I file migration su un ref. Torna null se il ref non esiste. */
export function baseMigrations(repoRoot: string, ref: string): string[] | null {
  try {
    return git(repoRoot, ["ls-tree", "-r", "--name-only", "-z", ref, "--", MIGRATIONS_DIR])
      .split("\0")
      .filter(Boolean);
  } catch {
    return null;
  }
}

/** Il primo ref della lista che esiste, con i suoi file. */
export function resolveBase(repoRoot: string, candidates: string[]): { ref: string; files: string[] } | null {
  for (const ref of candidates) {
    const files = baseMigrations(repoRoot, ref);
    if (files) return { ref, files };
  }
  return null;
}

/**
 * La radice del repo in cui il cancello sta GIRANDO, non quella in cui vive lo
 * script: sono cose diverse in un worktree, e in un repo di prova sono due
 * repo diversi. Senza questo il gate misurerebbe sempre e solo il repo di casa.
 */
export function repoRootFromCwd(cwd: string): string {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return cwd;
  }
}

if (import.meta.main) {
  void (async () => {
  const repoRoot = repoRootFromCwd(process.cwd());

  // Disk-vs-manifest drift does not depend on a base ref (main may not be
  // fetched yet: on a shallow CI checkout gates:fast runs BEFORE the `git
  // fetch … main` step), so it is checked first and unconditionally — a
  // clean manifest with no resolvable base must still exit 0.
  const embedded = await loadEmbeddedMigrations(repoRoot);
  const drift = embedded ? manifestDrift(diskMigrationContents(repoRoot), embedded) : [];
  if (drift.length > 0) {
    console.error(
      `✘ server/db/migrations-embedded.ts non rispecchia server/db/migrations/ (${drift.length} scostamento/i):\n` +
        drift.map((d) => `      ${d}`).join("\n") +
        `\n\n  Rigenera il manifest:\n` +
        `  bun run scripts/gen-migrations-manifest.ts\n`,
    );
    process.exit(1);
  }

  const explicit = process.env.MIGRATION_BASE_REF;
  const candidates = explicit ? [explicit] : ["main", "origin/main", "refs/remotes/origin/main"];

  const base = resolveBase(repoRoot, candidates);
  if (!base) {
    console.log(
      `✓ manifest a posto, ma base non risolvibile: nessuno di [${candidates.join(", ")}] esiste in\n` +
        `  questo checkout, quindi salto il controllo sui numeri (verrà ripetuto in CI dopo il fetch\n` +
        `  di main). In locale: passa MIGRATION_BASE_REF=<ref> per controllarlo anche qui.`,
    );
    process.exit(0);
  }

  const branch = branchMigrations(repoRoot);
  const collisions = findNumberCollisions(branch, base.files);
  const contatori = legacyNumbered(branch, base.files);

  if (collisions.length === 0 && contatori.length === 0) {
    console.log(
      `✓ migration a posto ` +
        `(${migrationFileNames(branch).length} file sul branch vs ${base.ref})`,
    );
    process.exit(0);
  }

  // Come si rimedia è lo stesso in tutti e due i casi: il file è di questo
  // branch, quindi non è applicato da nessuna parte e si può ricreare.
  const rimedio =
    `Rifallo con il prefisso timestamp, che non può collidere:\n` +
    `  bun run migration:new <slug>            # crea il file e rigenera il manifest\n` +
    `  # sposta dentro il tuo SQL, poi cancella il vecchio file\n` +
    `  bun run scripts/gen-migrations-manifest.ts\n` +
    `Le migration già su ${base.ref} sono APPLICATE sui database vivi: non si rinominano.`;

  if (collisions.length > 0) {
    console.error(`✘ ${collisions.length} numero/i di migration rivendicato/i da più file:\n`);
    for (const c of collisions) {
      console.error(`  ${c.version}:`);
      for (const f of c.files) {
        const dove = c.introduced.includes(f) ? "questo branch" : base.ref;
        console.error(`      ${f}   (${dove})`);
      }
    }
    console.error("");
  }

  if (contatori.length > 0) {
    console.error(
      `✘ ${contatori.length} migration nuova/e usa/no ancora un CONTATORE:\n` +
        contatori.map(f => `      ${f}`).join("\n") +
        `\n\n  Il contatore si sceglie alla nascita e si verifica all'atterraggio: fra i due\n` +
        `  momenti atterrano le altre card, ed è così che si sono persi 097, 100 e 101\n` +
        `  in una notte sola. Il prefisso nuovo è un timestamp UTC YYYYMMDDHHMMSS.\n`,
    );
  }

  if (collisions.length > 0 || contatori.length > 0) console.error(rimedio);
  process.exit(1);
  })();
}
