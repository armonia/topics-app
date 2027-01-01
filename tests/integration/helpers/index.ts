/**
 * Shared helpers for integration tests. Centralises the boilerplate
 * every test in this directory used to duplicate inline:
 *   - PROJECT_ROOT      — absolute path to the topics-app repo root
 *                         (was `path.resolve(import.meta.dirname, "../..")`
 *                         in every test file)
 *   - setupTestDataDir  — beforeAll(rmSync + process.env.DATA_DIR = ...)
 *                         (was a 3-line beforeAll in every test)
 *
 * Import from here in new tests. Migrating existing tests is mechanical:
 * delete the inline copies, add `import { ... } from "./helpers"`.
 */

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDatabase, getDatabase } from "../../../scripts/lib/db/db";
import { trackTestTmpDir } from "../../setup/test-tmp-dirs";
import { testTmpBase } from "../../helpers/test-tmp-base";

/**
 * Absolute path to the topics-app repo root, computed once from this
 * helper's own location so tests don't have to know how deep they sit.
 */
export const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");

/** Scratch roots created by `testTmpDir` in this process. */
const tmpRoots: string[] = [];

/**
 * A scratch folder UNIQUE to this process, under `<TMPDIR>/topics-test`.
 *
 * It keeps the suite hermetic when it runs in PARALLEL. With a constant path
 * (`/tmp/topics-phase-c-data`) two `bun test` runs started together in
 * different worktrees write and delete the SAME folder: on 2026-08-13 that
 * produced 15 red files, all under `tests/integration/`, and zero reds outside.
 * The red did not belong to the code under test.
 *
 * `mkdtempSync` creates the folder at once with a random suffix, so two
 * processes cannot collide. The folder is removed once the test file that
 * created it is over, after that file's own teardown: the preload sweeps it
 * (see `tests/setup/test-tmp-dirs.ts` for why it is not an `afterAll` from
 * here). It used to go in `process.on("exit")`, which `bun test` never calls.
 *
 * Use it for the ROOT of a test's scratch and derive the subpaths from it:
 *
 *   const ROOT = testTmpDir("live-phase-gate");
 *   const TEST_DATA = path.join(ROOT, "data");
 */
export function testTmpDir(label: string): string {
  // Under the `TMPDIR` of the run, so no other run on the host can see it (see
  // `tests/helpers/test-tmp-base.ts`). The base name is short
  // (`tt`) because a unix socket in a long path breaks the 104-character limit
  // (macOS `/var/folders/…`). Example result: `$TMPDIR/tt/live-phase-gate-a3Xk9Z`.
  const base = testTmpBase();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, `${label}-`));
  tmpRoots.push(path.resolve(dir)); // resolved: on Windows the short root has no drive letter, and the check below compares resolved paths
  trackTestTmpDir(dir, () => holdsOpenDatabase(dir));
  return dir;
}

/**
 * True while the process database singleton is a file inside `root`: a later
 * file's `initDatabase` may have been handed that open handle.
 */
function holdsOpenDatabase(root: string): boolean {
  let file: string;
  try {
    file = getDatabase().filename;
  } catch {
    return false;
  }
  return path.resolve(file).startsWith(root + path.sep);
}

/** True se `p` sta dentro (o è) una radice creata da `testTmpDir`. */
function isUnderTestTmp(p: string): boolean {
  const abs = path.resolve(p);
  return tmpRoots.some((root) => abs === root || abs.startsWith(root + path.sep));
}


/**
 * What `DATA_DIR` was before the first `setupTestDataDir` that no
 * `cleanupTestDataDir` has answered yet; null when none is pending.
 */
let dataDirBeforeSetup: { value: string | undefined } | null = null;

/**
 * Wipe `testDataDir` and point `process.env.DATA_DIR` at it. Call from
 * `beforeAll`, and pair it with `cleanupTestDataDir` in `afterAll`: the
 * cleanup puts `DATA_DIR` back.
 *
 * WHY THE CLEANUP PUTS IT BACK. `scripts/lib/db/db.ts` resolves the data folder as
 * `process.env.DATA_DIR || <root>/data`, and `bun test` runs every file of a
 * shard in one process. A `DATA_DIR` left behind sends every later
 * `initDatabase(ownTmpRoot)` to the SAME folder: on 08/10/2026
 * `server/attention/system-notices.test.ts` opened the `topics.db` that
 * `born-seen.test.ts` had just written and found its `topic:front` row, red in
 * every shard that ran `browser-state-store.test.ts` before them, green alone.
 * The saved value is the one before the first unanswered setup, so a file that
 * never cleans up does not hand its folder on through the next file's cleanup.
 *
 * Il path DEVE venire da `testTmpDir` (vedi sopra). Un path costante passa
 * i test da solo e li fa fallire a caso quando la suite gira due volte in
 * parallelo, quindi qui è un errore rumoroso invece che un rosso misterioso
 * fra tre settimane.
 */
export function setupTestDataDir(testDataDir: string): void {
  if (!isUnderTestTmp(testDataDir)) {
    throw new Error(
      `setupTestDataDir: "${testDataDir}" non viene da testTmpDir(). ` +
        `Un path fisso non è ermetico: due suite in parallelo si cancellano i dati a vicenda. ` +
        `Usa: const ROOT = testTmpDir("<label>")`,
    );
  }
  // Hand back the previous file's handle BEFORE moving DATA_DIR. `scripts/lib/db/db.ts`
  // keeps `_db` in a PROCESS singleton and a shard runs hundreds of files in
  // one process, so an open handle survives the file that opened it: the next
  // `createTestAppContext` gets THAT database, under this file's name, with the
  // previous file's rows still in it. Until now the isolation this helper
  // promises rested on every previous file remembering `cleanupTestDataDir`,
  // and 18 of the 46 files that use it do not. Closing here makes the promise
  // hold whatever the neighbours do, and closing is idempotent.
  closeDatabase();
  fs.rmSync(testDataDir, { recursive: true, force: true });
  dataDirBeforeSetup ??= { value: process.env.DATA_DIR };
  process.env.DATA_DIR = testDataDir;
}

/**
 * Il gemello di `setupTestDataDir`: chiude il DB e porta via la cartella.
 * Chiamalo da `afterAll`, passando la RADICE che il file ha creato con
 * `testTmpDir` (non la sola `data/`, se ne ha derivate altre).
 *
 * L'ordine non e' un dettaglio, e' tutto il punto. `scripts/lib/db/db.ts` tiene un
 * singleton `_db` di PROCESSO, e `bun test` fa girare ogni file nello stesso
 * processo: cancellare la cartella lasciando la maniglia aperta consegna al file
 * successivo un DB che punta a un albero che non esiste piu', e il primo
 * `.all()` esce con `SQLITE_IOERR_VNODE`. Misurato: 35 test rossi, tutti verdi
 * presi da soli. `closeDatabase` e' idempotente, quindi chiamarlo qui va bene
 * anche se un test lo aveva gia' chiuso per conto suo.
 */
export async function cleanupTestDataDir(dir: string): Promise<void> {
  closeDatabase();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // Windows keeps a folder busy while any handle in it is still open, which
    // says nothing about the code under test: the leftover stays in the temp dir.
    if (process.platform !== "win32") throw err;
    console.warn(`[test] could not remove ${dir}: ${err}`);
  }
  // Put back the DATA_DIR the setup found (see `setupTestDataDir`).
  if (dataDirBeforeSetup) {
    if (dataDirBeforeSetup.value === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = dataDirBeforeSetup.value;
    dataDirBeforeSetup = null;
  }
}
