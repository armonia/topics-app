/**
 * UN WORKTREE NUOVO PUO' MISURARSI DA SOLO.
 *
 * ── Il guasto ───────────────────────────────────────────────────────────────
 * `git worktree add` copia i file TRACCIATI, e `client/node_modules` non lo e':
 * un worktree di dispatch nasce senza. Li' `eslint` e `tsc` non partono, quindi
 * DUE dei cinque cancelli di review non misurano niente. Misurato il 18/08
 * prima della correzione: 95 worktree su 103 erano cosi', cioe' quasi ogni card
 * dispacciata veniva giudicata su meta' della barra — e fino a stasera quel
 * silenzio veniva anche letto come «checks rossi».
 *
 * ── Perche' installare e non collegare ──────────────────────────────────────
 * Un symlink alle dipendenze del checkout principale sembra gratis, ma un `bun
 * install` dentro il worktree scriverebbe in quelle VERE, e un ramo che cambia
 * `client/package.json` userebbe le sbagliate in silenzio.
 *
 * ── E il costo non e' quello che dice `du` ──────────────────────────────────
 * `du` riporta ~400 MB per worktree; e' la stima che mi aveva fatto scartare
 * questa strada, ed era sbagliata. Misurato con `df` prima e dopo
 * un'installazione vera: 7 MB e 0,8 secondi. Bun clona dalla sua cache globale e
 * APFS condivide i blocchi, quindi `du` conta file che sul disco non esistono
 * due volte.
 *
 * ── Cosa sorveglia questo test ──────────────────────────────────────────────
 * Non l'installazione (e' `bun` e funziona), ma il CABLAGGIO: che la creazione
 * la chiami, che sia best-effort, e che non parta dove non serve. Il resto e'
 * lettura del sorgente per la stessa ragione degli altri cancelli di questo
 * tipo: montare un worktree vero in un test costa secondi e una cartella.
 *
 * @covers WORKTREE-07
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const WORKTREE_MANAGER_SRC = readFileSync(resolve(import.meta.dir, "../../server/services/worktree-manager.ts"), "utf8");
// The install itself is shared with the node delivery checkout (`worktree-install-deps.ts`,
// used by both `worktree-manager.ts` and `node-check-worktree.ts`): one body, two callers.
const SRC = readFileSync(resolve(import.meta.dir, "../../server/lib/worktree-install-deps.ts"), "utf8");
const NODE_CHECK_WORKTREE_SRC = readFileSync(resolve(import.meta.dir, "../../server/services/node-check-worktree.ts"), "utf8");

/** Il corpo di `installWorktreeDeps`, fino alla sua chiusura. */
function corpo(): string {
  const i = SRC.indexOf("export async function installWorktreeDeps(");
  expect(i, "installWorktreeDeps e' cambiata di nome: aggiorna questo test").toBeGreaterThan(0);
  const fine = SRC.indexOf("\n}\n", i);
  expect(fine).toBeGreaterThan(i);
  return SRC.slice(i, fine);
}

describe("le dipendenze del client arrivano col worktree", () => {
  test("il corpo si trova (guardia contro un verde a vuoto)", () => {
    expect(corpo().length).toBeGreaterThan(200);
  });

  test("la creazione la CHIAMA: un worktree che nasce cieco e' il difetto", () => {
    const creazione = WORKTREE_MANAGER_SRC.slice(WORKTREE_MANAGER_SRC.indexOf("async function materialiseOnDisk"));
    expect(creazione.slice(0, 2600)).toContain("await installDeps(absPath)");
  });

  test("installa davvero, non collega: niente symlink alle dipendenze di main", () => {
    // Un `bun install` dentro un worktree symlinkato scriverebbe nel checkout
    // principale. Se un giorno qualcuno prova la scorciatoia, questo caso lo
    // ferma prima che il danno diventi «dipendenze sbagliate, in silenzio».
    expect(corpo()).toContain("runBounded(installArgv(dir)");
    expect(corpo()).not.toContain("symlink");
  });

  test("the manager is the PROJECT's, from its lockfile: no hardcoded `bun`", () => {
    // An installed Topics.app runs where `bun` is not on PATH, and a pnpm or
    // npm project would not want it anyway. `installArgv` carries the
    // per-manager "do not rewrite the lockfile" flag, so a branch that changes
    // the dependencies still gets the lockfile of ITS branch.
    expect(corpo()).not.toContain('"bun"');
    expect(corpo()).toContain("installArgv(dir)");
  });

  test("a missing manager is SAID on the same channel, not spawned into an ENOENT", () => {
    // The warn is what the person reads; a spawn that throws on a missing
    // binary would land in the same `catch` as a network failure and read as
    // "install failed" with no hint of why.
    const c = corpo();
    expect(c).toContain("missingPackageManager(dir)");
    expect(c.indexOf("missingPackageManager(dir)")).toBeLessThan(c.indexOf("runBounded("));
    expect(c).toMatch(/console\.warn\(`\[worktree-install-deps\] deps NOT installed in \$\{dir\}: \$\{missing\}`\)/);
  });

  test("best-effort: un install fallito NON impedisce la nascita del worktree", () => {
    // L'agente puo' lavorare lo stesso, e i cancelli che non partono adesso lo
    // DICONO (uscita 97) invece di andare rossi. Un throw qui trasformerebbe un
    // degrado onesto in una card che non nasce.
    // runBounded reports a spawn failure as a value (`spawnError`), never a throw.
    expect(corpo()).toContain("run.spawnError");
    expect(corpo()).not.toContain("throw");
  });

  test("non parte dove non c'e' un package.json: non ogni progetto ne ha uno", () => {
    expect(corpo()).toContain('existsSync(join(dir, "package.json"))');
  });

  test("the node delivery checkout CALLS it too: a bar with local commands needs its dependencies", () => {
    // node-check-worktree.ts is the second caller of the same body, and its call
    // never had a test of its own: a refactor that dropped it would fall back to
    // "nothing installed" with nothing going red (card dcdee50e).
    const creazione = NODE_CHECK_WORKTREE_SRC.slice(NODE_CHECK_WORKTREE_SRC.indexOf("export async function openNodeCheckWorktree"));
    expect(creazione.slice(0, 2300)).toContain("await (input.install ?? installWorktreeDeps)(path)");
  });

  test("DUE installazioni: la radice e il client, non una sola", () => {
    // La radice porta `bun-types`: senza, il typecheck muore su «Cannot find
    // type definition file for 'bun'», che sembra un errore del ramo e non lo
    // e'. Misurato su `soaring-cypress`: con le dipendenze di radice quel ramo
    // fa 0 errori. Il client porta eslint e tsc. Ne manca una, e mezza barra
    // tace — che e' il difetto di partenza, spostato di un livello.
    expect(corpo()).toContain('[absPath, join(absPath, "client")]');
  });

  test("the ceiling is on the TOTAL of root plus client, not per install", () => {
    expect(corpo()).toContain("timeoutMs - (Date.now() - started)");
    expect(corpo()).toContain("timeoutMs: left");
  });
});
