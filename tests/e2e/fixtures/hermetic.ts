/**
 * Il confine ermetico fra un file di spec e il successivo.
 *
 * PERCHÉ. La suite gira in serie contro UN server e UN SQLite: senza confini,
 * ogni file eredita ciò che i ~200 test precedenti hanno lasciato — topic
 * archiviate che i locator per nome ripescano, layout di progetto, tombstoni,
 * pane fantasma, contesti browser vivi. È quello che rende i rossi *mobili*:
 * `grid-split` si rompe solo in fondo alla run, non dopo il suo vero
 * predecessore, e le stesse spec da sole sono verdi. Un test che passa solo se
 * eseguito da solo non sta dimostrando niente su nessuno dei due lati.
 *
 * COSA FA. `hermetic()` registra un `beforeAll` che riporta il server allo stato
 * esatto in cui il `globalSetup` l'aveva lasciato: DB fotografato riga per riga
 * (`POST /api/test/reset`), contesti browser chiusi, sessioni di terminale
 * uccise. Non "azzera": RIPRISTINA una baseline seminata — la topic "Web Search
 * Test" coi suoi messaggi, "Best Ramen", le ui_state resettate. La differenza
 * non è accademica: un reset che svuota e basta fa *auto-skippare* le spec che
 * si aspettano un workspace popolato (misurato: 26 passati diventarono 23
 * passati + 5 skippati, e sembrava un miglioramento).
 *
 * GRANULARITÀ: per FILE, non per test. Dentro un file la contaminazione è
 * voluta — è il `beforeAll` che semina e i test che ci lavorano sopra, in ordine
 * dichiarato. È FRA i file che nessuno ha mai dichiarato niente.
 *
 * DOVE VA. Una riga sola, subito dopo gli import, in ogni spec:
 *
 *     import { hermetic } from "./fixtures/hermetic";
 *     hermetic(test);
 *
 * Deve essere una chiamata esplicita e non un import con effetti collaterali: il
 * modulo viene valutato UNA volta per worker (cache ESM), quindi un hook
 * registrato a livello di modulo finirebbe solo sul primo file che lo importa —
 * e gli altri 77 resterebbero scoperti in silenzio. Il `test` va passato perché
 * metà delle spec non usa quello di `@playwright/test` ma uno esteso
 * (`fixtures/chat.fixture`, `fixtures/browser.fixture`): registrare l'hook
 * sull'oggetto sbagliato è un errore che Playwright rifiuta a runtime.
 * `tests/e2e/hermetic-coverage.spec.ts` verifica che nessuno se la dimentichi.
 */

import { request as playwrightRequest, type APIRequestContext, type Browser, type TestInfo } from "@playwright/test";
import { E2E_BASE } from "../helpers/test-server";
import { OPEN_ON_ALL_CARDS } from "../helpers/open-on-all-cards";
import { acquireServerLock } from "../helpers/server-lock";
import { slackMs } from "../../helpers/time-slack";
import { drainTerminalSessions } from "../helpers/drain-terminals";
import { closeAllBrowserContexts, waitForPaneStoreQuiet } from "../helpers/api-fixtures";
import {
  diagnoseServerDeath,
  runLockStolenBy,
  withServerDeathDiagnosis,
} from "../helpers/server-death";

/**
 * Uccide le sessioni di terminale rimaste vive.
 *
 * Il reset del DB cancella la RIGA in `terminal_sessions`, ma la PTY vive nel
 * bridge, fuori da SQLite: senza questo passaggio resterebbe un processo vivo
 * senza riga: il reconcile la vedrebbe come orfana e i file successivi
 * troverebbero tab di terminale che nessuno ha aperto. Chi la chiude davvero è
 * l'endpoint vero, lo stesso che usa la UI — non una copia di test della logica.
 */
async function killLiveTerminalSessions(request: APIRequestContext): Promise<string[]> {
  const res = await request.get(`${E2E_BASE}/api/terminal/sessions`).catch(() => null);
  if (!res?.ok()) return [];
  // La rotta risponde con un ARRAY NUDO, non con `{ sessions: [...] }`.
  //
  // La prima stesura leggeva `body.sessions`, che su un array e' `undefined`:
  // `ids` era sempre vuoto e questa funzione non ha MAI ucciso niente, in
  // silenzio, per tutto il tempo in cui e' esistita. Il costo si e' visto nella
  // nightly (run 31970135356): `terminal-session-resume` creava due sessioni e
  // il caso dopo non le trovava piu' nella lista, perche' la lista era piena di
  // relitti dei file precedenti e il `reconcile` del server faceva pulizia a
  // modo suo mentre la spec correva.
  //
  // Le due forme si accettano entrambe: se un giorno la rotta si avvolge in un
  // oggetto, questa pulizia non torna muta senza dirlo.
  const body = (await res.json().catch(() => null)) as
    | { sessions?: Array<{ id?: string }> }
    | Array<{ id?: string }>
    | null;
  const righe = Array.isArray(body) ? body : (body?.sessions ?? []);
  const ids = righe.map((s) => s.id).filter((id): id is string => !!id);
  await Promise.all(
    ids.map((id) => request.delete(`${E2E_BASE}/api/terminal/sessions/${encodeURIComponent(id)}`).catch(() => {})),
  );
  return ids;
}

/**
 * How long a terminal teardown gets before it is called stuck, on a COLD
 * machine. Multiplied by the load at the call site.
 *
 * WHY 15 AND NOT THE 2 IT STARTED AT. Two seconds was written from this Mac,
 * where a PTY dies in milliseconds. On CI it was not enough: run 34675029755
 * shard 4, «2 terminal session(s) survived the reset AND 2000ms of DELETEs»,
 * and every file after it in that shard died — the same cascade the wait was
 * added to stop, one budget short.
 *
 * The ids are DIFFERENT on every occurrence, which is what says this is the
 * race and not one stuck process: `retireTerminalSession` drops the row and the
 * map and sends `kill` to the bridge, but the roster read reconciles against
 * the bridge and writes a still-living PTY back. The loop simply has to outlast
 * the kill, and a GitHub runner is not overloaded — it is slow, which
 * `loadavg` cannot see (so the factor there reads x1.0 and widens nothing).
 *
 * CORRECTION, 2026-09-14. Both runs cited here (34675029755 and 34669019794,
 * shard 4) had "Bridge init failed" at boot, and every DELETE answered 503: the
 * roster was never reconciled, so no budget could have won. That was a server
 * bug, fixed in `createTerminalRouter`. The drain still covers a slow kill.
 *
 * IT COSTS NOTHING WHEN THERE IS NOTHING TO DRAIN. The drain is only entered
 * when the reset already left survivors, and it returns the moment the list is
 * empty. A clean board never pays this number; only a teardown that is losing
 * does, and there the alternative is a hundred reds.
 */
const TERMINAL_TEARDOWN_MS = 15_000;

/** The session ids the server still lists, i.e. whatever survived a kill. */
async function liveTerminalSessionIds(request: APIRequestContext): Promise<string[]> {
  const res = await request.get(`${E2E_BASE}/api/terminal/sessions`).catch(() => null);
  if (!res?.ok()) return [];
  const body = (await res.json().catch(() => null)) as
    | { sessions?: Array<{ id?: string }> }
    | Array<{ id?: string }>
    | null;
  const righe = Array.isArray(body) ? body : (body?.sessions ?? []);
  return righe.map((s) => s.id).filter((id): id is string => !!id);
}

/**
 * Riporta il server alla baseline del `globalSetup`. Esportata a parte perché
 * una spec può volerla anche a metà file (dopo un test che sporca in modo
 * irreparabile), non solo all'inizio.
 */
export async function resetToBaseline(): Promise<void> {
  // Prima di tutto: la porta è ancora NOSTRA? Costa una lettura di file, e copre
  // il caso peggiore — un altro checkout che ci ha ammazzato il server e ne ha
  // messo uno suo. Quello risponde, quindi nessun ECONNREFUSED lo tradisce: la
  // suite proseguirebbe contro il database sbagliato producendo verdi e rossi
  // ugualmente insignificanti. Meglio fermarsi al primo file che se ne accorge.
  const thief = runLockStolenBy();
  if (thief !== null) {
    throw new Error(diagnoseServerDeath() ?? `[hermetic] la porta è passata alla run PID ${thief}.`);
  }

  const request = await playwrightRequest.newContext({ ignoreHTTPSErrors: true });
  try {
    await resetToBaselineInner(request);
  } catch (err) {
    // Questo `beforeAll` è la PRIMA cosa che ogni file di spec chiede al
    // server: se il server è morto a metà run, il primo a inciamparci è
    // sempre lui. È quindi il posto giusto per dirlo — invece di lasciare che
    // `maxFailures` abortisca dopo 8 ECONNREFUSED che accusano il codice.
    throw withServerDeathDiagnosis(err);
  } finally {
    await request.dispose();
  }
}

async function resetToBaselineInner(request: APIRequestContext): Promise<void> {
  // Prima lo stato in RAM del processo: il reset del DB non lo vede, e un
  // contesto browser vivo si ripresenta a ogni client che si connette dopo.
  await closeAllBrowserContexts(request);
  await killLiveTerminalSessions(request);
  // Poi si aspetta che nessuno stia più scrivendo il pane-store. Le flush di
  // teardown sono CAS-gated (`?base=`) e il reset alza i `server_seq` sopra
  // qualunque cosa sia in volo, quindi questa è cintura in più — ma una PUT
  // debounced di una pagina che sta ancora morendo non è gated, e arriverebbe
  // *dopo* il ripristino.
  await waitForPaneStoreQuiet(request);

  const res = await request.post(`${E2E_BASE}/api/test/reset`);
  if (!res.ok()) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `[hermetic] reset del server fallito: ${res.status()} ${res.statusText()} ${detail}\n` +
        `Un reset che fallisce in silenzio è esattamente ciò che nessuno vede fallire: ` +
        `il file riparte dallo stato lasciato dal precedente e il rosso spunta altrove.`,
    );
  }

  // AND NOW CHECK THEY ARE ACTUALLY DEAD, because once they were not.
  //
  // Measured in the trace of `TERMUI-04`, CI run 34561185449 shard 3: the
  // `beforeAll` lists FOUR sessions and fires four DELETEs; the reset runs right
  // after; and the `beforeEach` of the first test reads the list again and finds
  // the SAME four ids — before any browser exists that could have recreated them.
  // The test opened two shells and counted four, then six, then eight on retries.
  //
  // The why is in the comment on `killLiveTerminalSessions`: the PTY lives in the
  // bridge, outside SQLite. The reset deletes the rows, the server's reconcile
  // finds the processes still alive and writes them back. Killing first and
  // resetting second therefore leaves open the door they come back through.
  //
  // Further rounds close the ones that were merely slow. If they survive those
  // too the file does NOT start: a red that names the ids here beats a red twelve
  // files later on a spec that has nothing to do with it.
  //
  // WHY IT WAITS INSTEAD OF ASKING TWICE. The first version fired the second
  // round of DELETEs in the same millisecond as the check, which asks a process
  // to have died in no time at all. Killing a PTY is a round trip to the bridge
  // and back; on a machine with slack that is instant, and on a CI runner it is
  // not. Measured on 2026-09-12, CI run 34669019794 shard 4: two sessions left
  // by `chrome-bar-surface-inventory.spec.ts` survived, `dashboard.spec.ts`
  // refused to start, and EVERY file after it in that shard died at 0 ms - 100+
  // reds from one slow teardown. The same pair, run back to back on this Mac
  // straight after: 15 green. It is a race, not a stuck process, and a guard
  // that gives a race no time measures the machine.
  //
  // The window follows the load like the rest of the suite (`slackMs`), because
  // the thing it is waiting for gets slower for exactly the reason the machine
  // is loaded. But it is only ENTERED when the reset already left survivors, so
  // a clean board pays nothing and the number can be sized for a cold machine
  // instead of for this Mac — see `TERMINAL_TEARDOWN_MS`.
  const survivors = await liveTerminalSessionIds(request);
  if (survivors.length > 0) {
    const stubborn = await drainTerminalSessions(
      () => liveTerminalSessionIds(request),
      () => killLiveTerminalSessions(request),
      slackMs(TERMINAL_TEARDOWN_MS),
    );
    if (stubborn.length > 0) {
      throw new Error(
        `[hermetic] ${stubborn.length} terminal session(s) survived the reset AND ` +
          `${slackMs(TERMINAL_TEARDOWN_MS)}ms of DELETEs: ${stubborn.join(", ")}\n` +
          `The PTY lives in the bridge, not in SQLite: the reset deletes the row and the reconcile writes ` +
          `it back while the process is alive. The phantom tabs later files find are born here.`,
      );
    }
  }
}

/**
 * The caller's `test` object, the base one or one built with `test.extend`.
 * Only the two hooks are asked for, so any custom fixture fits without a cast.
 */
type HookRegistrar = {
  beforeAll: (fn: (fixtures: { browser: Browser }, testInfo: TestInfo) => Promise<void>) => void;
  afterAll: (fn: () => Promise<void>) => void;
};

/** Every context this file opens, the test's own and the ones a spec or a clip opens by hand. */
function openContextsOnAllCards(test: HookRegistrar): void {
  let restore: (() => void) | null = null;
  test.beforeAll(async ({ browser }) => {
    const make = browser.newContext;
    browser.newContext = async (options) => {
      const context = await make.call(browser, options);
      await context.addInitScript(OPEN_ON_ALL_CARDS);
      return context;
    };
    restore = () => { browser.newContext = make; };
  });
  test.afterAll(async () => { restore?.(); restore = null; });
}

/** Registra il confine ermetico per QUESTO file di spec. Va chiamata a top-level. */
export function hermetic(test: HookRegistrar, { boardOpens = "all" }: { boardOpens?: "all" | "for-you" } = {}): void {
  if (boardOpens === "all") openContextsOnAllCards(test);
  // The reset and the pane store are server-wide, so with --workers=2 a file
  // starting on one worker wipes the other worker's topics mid-test. Files take
  // turns: the lock is held from this reset to the file's afterAll.
  let release: (() => void) | null = null;
  // Playwright parses the first parameter and rejects anything but a destructuring pattern.
  // eslint-disable-next-line no-empty-pattern
  test.beforeAll(async ({}, testInfo) => {
    // Waiting for the other worker's file is not this hook's work: without
    // lifting the timeout, a file that holds the lock longer than one test
    // timeout fails the waiting hook instead of queueing it.
    const budget = testInfo.timeout;
    const queuedAt = Date.now();
    testInfo.setTimeout(0);
    release = await acquireServerLock(E2E_BASE);
    testInfo.setTimeout(budget === 0 ? 0 : budget + (Date.now() - queuedAt));
    await resetToBaseline();
  });
  test.afterAll(async () => {
    release?.();
    release = null;
  });
}
