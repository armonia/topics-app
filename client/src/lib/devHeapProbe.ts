/**
 * Sonda di memoria del renderer: CHI tiene la heap, misurato invece che dedotto.
 *
 * PERCHE' ESISTE. Il 2026-07-29 il processo WebContent della finestra principale
 * teneva **1844 MB** — il 58% dei 3,2 GB dell'intera app — con la curva PIATTA
 * (misurata su cinque minuti: 3,18 / 3,25 / 3,22 / 3,15 / 3,16 / 3,15 GB). Non
 * una crescita in corso, quindi: memoria gia' presa e mai restituita. E quel
 * processo non e' una pane browser, e' la UI React.
 *
 * Da fuori, `footprint` dice quanto ma non dice CHI. WebKit non espone
 * `performance.memory` e non c'e' un CDP a cui chiedere uno heap snapshot senza
 * aprire il Web Inspector a mano. Restava indovinare — e oggi indovinare e' gia'
 * costato due fix sbagliati: un tetto sulle pane che ha fatto crescere la memoria
 * dodici volte, e un reaper che rendeva caro ogni ⌘R.
 *
 * COME. Non prova a pesare la heap: chiede a chi possiede lo stato di
 * DICHIARARSI. Ogni proprietario registra una funzione che riporta le proprie
 * dimensioni, la sonda le somma e scrive il risultato. Le stime sono
 * approssimate per costruzione (in JS non esiste `sizeof`), ma i CONTEGGI sono
 * esatti — ed e' il conteggio che dice se qualcosa cresce senza potatura, che e'
 * la domanda vera.
 *
 * SICUREZZA. Non parte mai da sola: legge `dev-heap-probe` dallo ui-state e gira
 * solo se `{"armed": true}`. Stessa forma di `devLayoutProbe`, one-shot.
 *
 * Uso:
 *   curl -sk -X PUT https://localhost:3333/api/ui-state/dev-heap-probe \
 *        -H 'content-type: application/json' -d '{"armed":true}'
 *   (ricaricare la finestra, poi lasciarla ferma quindici minuti)
 *   curl -sk https://localhost:3333/api/ui-state/dev-heap-probe-result
 *
 * For a leak that takes hours, arm with `{"armed":true,"minutes":180}`: one
 * sample every five minutes (see `samplingPlan`). Every sample also carries
 * `detached`, the subtrees that left the document and are still alive
 * (`lib/detachedCensus.ts`), which is the half of the DOM `dom` cannot see.
 * A long run is not one-shot: it survives reloads of the window that started
 * it until its deadline (see `planRun`); a sample with `boot: true` marks a reload.
 *
 * Ogni campione porta anche un CENSIMENTO DEL DOM (`dom`): quanti `<svg>` sono
 * vivi e sotto quale `data-testid` stanno. I proprietari registrati dicono chi
 * tiene la heap JS; il censimento dice chi tiene i layer del compositore, che
 * la heap JS non vede. Vedi `domCensus`.
 */

import { collectFeatureWeights } from './featureWeight';
import { loadFeatureWeightSources } from './featureWeightStart';
import { fetchProbeState, readProbeArming, writeProbeState } from './devProbeProtocol';
import { DetachedTracker, observeDetached, type DetachedReport } from './detachedCensus';
import { subscribeFrames } from './wsFrameBus';

const FLAG_KEY = 'dev-heap-probe';
const RESULT_KEY = 'dev-heap-probe-result';
/** Spread of the claim delay when several open windows hear the same arming. */
const LIVE_ARM_JITTER_MS = 2_000;

/** Cosa un proprietario di stato dichiara di tenere. */
export interface HeapReport {
  /** Quante voci di primo livello (sessioni, terminali, voci di cache). */
  entries: number;
  /** Quanti elementi in totale dentro quelle voci (messaggi, righe, byte). */
  items?: number;
  /** Stima in byte. Approssimata: serve l'ordine di grandezza, non il valore. */
  bytes?: number;
  /** Qualsiasi dettaglio utile a capire (la voce piu' grossa, la piu' vecchia). */
  detail?: Record<string, unknown>;
}


/** Il censimento del DOM: quanti `<svg>` ci sono, e sotto CHI stanno. */
export interface DomCensus {
  /** `document.querySelectorAll('svg').length`, il numero della barra. */
  svg: number;
  /** Nodi totali: serve a distinguere "crescono gli svg" da "cresce tutto". */
  nodes: number;
  /**
   * Quanti `<svg>` per proprietario, decrescente. Il proprietario e' il
   * `data-testid` piu' vicino risalendo, o il nome della classe del padre
   * quando non c'e' nessun testid: il totale dice CHE cresce, questo dice CHI.
   */
  perOwner: Record<string, number>;
}

/** Quanti proprietari tenere: la coda lunga e' rumore, la testa e' la diagnosi. */
const TOP_OWNERS = 12;

/**
 * Conta gli `<svg>` vivi nel documento e li raggruppa per proprietario.
 *
 * PERCHE' IL CONTEGGIO E NON IL PESO. Ogni `<svg>` promosso si porta dietro un
 * layer CoreAnimation con backing IOSurface, e quel backing NON sta nella heap
 * JS: e' invisibile a `heap` e a `vmmap`, si vede solo da `footprint`. Quindi la
 * grandezza da sorvegliare non e' un numero di byte che non possiamo leggere da
 * qui, e' il CONTEGGIO dei nodi, che possiamo leggere esattamente.
 *
 * A schermo fermo questo numero deve essere PIATTO. Se sale, qualcuno monta
 * icone e non le smonta, e `perOwner` dice chi.
 */
export function domCensus(doc: Document | undefined = globalThis.document): DomCensus {
  if (!doc) return { svg: 0, nodes: 0, perOwner: {} };
  const svgs = doc.querySelectorAll('svg');
  const perOwner = new Map<string, number>();
  for (const el of svgs) {
    const owner = el.closest('[data-testid]')?.getAttribute('data-testid');
    // Senza testid il nome della classe del padre e' la traccia meno peggio:
    // non identifica il componente, ma raggruppa le occorrenze dello stesso.
    const key = owner ?? `class:${el.parentElement?.className || '?'}`.slice(0, 80);
    perOwner.set(key, (perOwner.get(key) ?? 0) + 1);
  }
  const top = [...perOwner.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_OWNERS);
  return {
    svg: svgs.length,
    nodes: doc.getElementsByTagName('*').length,
    perOwner: Object.fromEntries(top),
  };
}

/** Paths of the live document, by owner and lucide icon: the series that names a growing group (card 1e158148). */
export interface PathCensus {
  /** `document.querySelectorAll('svg path').length`. */
  paths: number;
  /** Paths per `owner | icon`, descending; the owner is the nearest `data-testid` and the icon its lucide class. */
  perGroup: Record<string, number>;
}

/**
 * Counts `svg path` nodes and groups them by nearest `data-testid` plus the
 * lucide class of the owning svg. A group whose count climbs between samples on
 * a still screen is the one mounting icons it never unmounts.
 */
export function pathCensus(doc: Document | undefined = globalThis.document): PathCensus {
  if (!doc) return { paths: 0, perGroup: {} };
  const nodes = doc.querySelectorAll('svg path');
  const perGroup = new Map<string, number>();
  for (const el of nodes) {
    const owner = el.closest('[data-testid]')?.getAttribute('data-testid') ?? '(none)';
    const icon = (el.closest('svg')?.getAttribute('class') ?? '')
      .split(' ')
      .find((c) => c.startsWith('lucide-') && c !== 'lucide') ?? '(plain)';
    const key = `${owner} | ${icon}`.slice(0, 100);
    perGroup.set(key, (perGroup.get(key) ?? 0) + 1);
  }
  const top = [...perGroup.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_OWNERS);
  return { paths: nodes.length, perGroup: Object.fromEntries(top) };
}

/**
 * Misura tutti i proprietari registrati. Esportata per i test e per la console.
 *
 * IL REGISTRO NON E' PIU' QUI. Questa sonda aveva il suo elenco di proprietari,
 * e `lib/featureWeight.ts` ne ha uno per l'inventario mostrato all'utente: due
 * elenchi della stessa cosa divergono al primo che ne aggiorna uno solo, e il
 * modo in cui divergono e' silenzioso (una voce che manca sembra una voce a
 * zero). Adesso ce n'e' uno, e questa sonda ne e' un LETTORE.
 *
 * Cosa cambia per chi la usava: niente nella forma del risultato. Le voci sono
 * le stesse `{entries, items, bytes, detail}` di prima, piu' quelle che
 * l'inventario ha aggiunto — che e' il punto: la diagnosi vede tutto cio' che
 * vede l'utente, e non un sottoinsieme deciso mesi fa.
 */
export function collectHeapReport(): Record<string, HeapReport & { error?: string }> {
  const out: Record<string, HeapReport & { error?: string }> = {};
  for (const v of collectFeatureWeights()) {
    out[v.id] = v.errore
      // `entries: -1` era gia' la convenzione di questa sonda per «non
      // misurato»: si conserva, perche' i risultati vecchi si confrontano con
      // i nuovi e cambiarla farebbe leggere un errore come un conteggio.
      ? { entries: -1, error: v.errore }
      : { entries: v.peso.entries, items: v.peso.items, bytes: v.peso.bytes, detail: v.peso.detail };
  }
  return out;
}

/**
 * Ogni quanto campionare, e per quante volte.
 *
 * Trentuno campioni a mezzo minuto fanno QUINDICI MINUTI, che e' la finestra
 * chiesta dalla barra: il primo campione e' il T0 e l'ultimo il T15, dallo
 * stesso comando e sulla stessa finestra tenuta ferma. Con dieci campioni la
 * misura durava cinque minuti, e a cinque al minuto un delta di venticinque
 * nodi si confonde col rumore di un paio di render.
 */
const SAMPLE_EVERY_MS = 30_000;
const SAMPLES = 31;

/**
 * A long run, for a leak that takes hours (card f63aed23: +1.5 GB in three
 * hours of use). Arm with `{"armed": true, "minutes": 180}`. Past the default
 * fifteen minutes the interval stretches to five minutes: the whole series is
 * rewritten into ui-state at every sample, and 361 samples at 30 s would turn
 * the probe into a growing write of its own.
 */
const LONG_SAMPLE_EVERY_MS = 300_000;
const MAX_MINUTES = 24 * 60;

/** How often and how many times to sample, from the `minutes` of the flag. */
export function samplingPlan(minutes: unknown, everySeconds?: unknown): { everyMs: number; samples: number } {
  const m = typeof minutes === 'number' && Number.isFinite(minutes) ? Math.min(minutes, MAX_MINUTES) : 0;
  if (m <= 15) return { everyMs: SAMPLE_EVERY_MS, samples: SAMPLES };
  // `everySeconds: 60` asks for a one-minute series on a long run (path census, card 1e158148).
  const every = typeof everySeconds === 'number' && Number.isFinite(everySeconds)
    ? Math.min(Math.max(everySeconds, 60), 300) * 1000
    : LONG_SAMPLE_EVERY_MS;
  return { everyMs: every, samples: Math.floor((m * 60_000) / every) + 1 };
}

/** One snapshot, right now: DOM census plus every registered owner's weight. */
export function heapSnapshot(): { dom: DomCensus; owners: Record<string, HeapReport> } {
  return { dom: domCensus(), owners: collectHeapReport() };
}

interface ProbeSample {
  at: string;
  /** True on the first sample after a reload resumed the run: the detached tracker starts empty again. */
  boot?: boolean;
  /** The window took over a run whose owner had gone quiet (app relaunched, webview recreated). */
  adopted?: boolean;
  /** Why this sample carries no measurement: a tick that threw used to stop the series without a trace. */
  error?: string;
  dom?: DomCensus;
  paths?: PathCensus;
  detached?: DetachedReport;
  owners?: Record<string, HeapReport>;
}

const WINDOW_ID_KEY = 'topics.devHeapProbe.window';

/**
 * Which window owns a long run. sessionStorage survives a reload of the same
 * webview and is not shared with other windows or the phone, so the run goes
 * on in the window that started it and nowhere else.
 */
function probeWindowId(): string {
  try {
    const known = sessionStorage.getItem(WINDOW_ID_KEY);
    if (known) return known;
    const id = Math.random().toString(36).slice(2, 10);
    sessionStorage.setItem(WINDOW_ID_KEY, id);
    return id;
  } catch {
    return 'unknown';
  }
}

export type RunPlan =
  | { action: 'skip'; retryInMs?: number }
  | { action: 'finish'; flag: { armed: false } }
  | {
      action: 'run';
      flag: Record<string, unknown>;
      everyMs: number;
      samples: number;
      until?: number;
      resumed: boolean;
      adopted?: boolean;
      series: ProbeSample[];
    };

/**
 * True when the run's owner has written nothing for two intervals: it is gone.
 * Measured on 2026-12-06: a 180 minute run stopped after two samples, and after
 * the app relaunched (new webview, empty sessionStorage) every boot found a
 * foreign owner and skipped, so the run sat armed and silent until its deadline.
 */
function lastSampleAt(previous: { until?: unknown; series?: unknown } | undefined, until: number): number | null {
  if (previous?.until !== until || !Array.isArray(previous.series) || previous.series.length === 0) return null;
  const last = Date.parse(String((previous.series[previous.series.length - 1] as ProbeSample).at));
  return Number.isFinite(last) ? last : null;
}

function ownerIsGone(previous: { until?: unknown; series?: unknown } | undefined, until: number, everyMs: number, now: number): boolean {
  const last = lastSampleAt(previous, until);
  return last !== null && now - last > 2 * everyMs;
}

/** Slack past the two-interval mark, so the retry lands after the owner counts as gone. */
const ADOPT_RETRY_SLACK_MS = 5_000;

/**
 * When a window that skipped a foreign run should look again. Without a retry a
 * quick relaunch (last sample under two intervals old) left the new window
 * silent until the deadline: it skipped once at boot and never asked again.
 * The retry lands just after the owner would count as gone; if the owner is
 * alive the next look skips again and plans the next retry.
 */
function adoptRetryIn(previous: { until?: unknown; series?: unknown } | undefined, until: number, everyMs: number, now: number): number | undefined {
  const last = lastSampleAt(previous, until);
  const wait = last === null ? 2 * everyMs : Math.max(0, last + 2 * everyMs - now) + ADOPT_RETRY_SLACK_MS;
  return now + wait < until ? wait : undefined;
}

/**
 * What a window does with the arming flag it found at boot.
 *
 * A SHORT run (fifteen minutes or less) is one-shot as before: the flag goes
 * back to `armed:false` at once, so a reload never starts a second run.
 *
 * A LONG run is a DEADLINE, not a one-shot. Card 17fede3d: a run armed for 180
 * minutes stopped after 30, because the window reloaded once and the one-shot
 * flag was already off, so three hours of use were never measured in one
 * piece. Now the first window to see the flag writes `until` and its own id
 * into it; after a reload that same window finds the flag still armed, keeps
 * the series it had written, and goes on until `until`. Any other window
 * (a second desktop window, the phone) leaves the run alone, unless the owner
 * has gone quiet for two intervals: then the first window to boot adopts the
 * run and its series (see `ownerIsGone`).
 */
export function planRun(arming: Record<string, unknown>, previous: unknown, windowId: string, now: number): RunPlan {
  const plan = samplingPlan(arming.minutes, arming.everySeconds);
  if (plan.everyMs === SAMPLE_EVERY_MS) {
    return { action: 'run', flag: { armed: false }, everyMs: plan.everyMs, samples: plan.samples, resumed: false, series: [] };
  }
  const owner = typeof arming.owner === 'string' ? arming.owner : null;
  const until = typeof arming.until === 'number' ? arming.until : null;
  const prev = previous as { until?: unknown; series?: unknown } | undefined;
  if (owner !== null && owner !== windowId) {
    if (until === null || now >= until) return { action: 'skip' };
    if (!ownerIsGone(prev, until, plan.everyMs, now)) {
      const retryInMs = adoptRetryIn(prev, until, plan.everyMs, now);
      return retryInMs === undefined ? { action: 'skip' } : { action: 'skip', retryInMs };
    }
    const series = prev?.series as ProbeSample[];
    const flag = { ...arming, owner: windowId };
    return { action: 'run', flag, everyMs: plan.everyMs, samples: plan.samples, until, resumed: true, adopted: true, series };
  }
  if (until === null) {
    const deadline = now + (plan.samples - 1) * plan.everyMs;
    return {
      action: 'run',
      flag: { ...arming, until: deadline, owner: windowId },
      everyMs: plan.everyMs,
      samples: plan.samples,
      until: deadline,
      resumed: false,
      series: [],
    };
  }
  if (now >= until) return { action: 'finish', flag: { armed: false } };
  const series = prev?.until === until && Array.isArray(prev.series) ? (prev.series as ProbeSample[]) : [];
  return { action: 'run', flag: arming, everyMs: plan.everyMs, samples: plan.samples, until, resumed: true, series };
}

/**
 * Avvia la sonda se armata. Ritorna una funzione di stop idempotente.
 *
 * Campiona nel TEMPO e non una volta sola: una fotografia dice quanto c'e'
 * adesso, una serie dice se cresce — e "cresce senza potatura" e' la diagnosi
 * che serve. Dieci campioni a mezzo minuto coprono cinque minuti d'uso.
 *
 * `__topicsHeapSnapshot` lives on `window` regardless of arming: it lets a
 * test (or a console) take ONE snapshot right now, without waiting the
 * fifteen minutes of the time series — same spirit as `__topicsMessageSweep`
 * in `hooks/useChat.ts`.
 */
export function initDevHeapProbe(): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let stopObserver: (() => void) | null = null;

  (window as unknown as { __topicsHeapSnapshot?: typeof heapSnapshot }).__topicsHeapSnapshot = heapSnapshot;

  let retry: ReturnType<typeof setTimeout> | null = null;
  let active = false;

  const readLive = async (): Promise<[Record<string, unknown> | null, unknown]> => {
    const [flag, previous] = await Promise.all([fetchProbeState(FLAG_KEY), fetchProbeState(RESULT_KEY)]);
    const arming = (flag as { armed?: unknown } | undefined)?.armed === true ? (flag as Record<string, unknown>) : null;
    return [arming, previous];
  };

  // The first look takes the flag from the boot snapshot, so an unarmed boot costs
  // no request. The RESULT is never in that snapshot (the server leaves it out,
  // `UI_STATE_INIT_EXCLUDED_PREFIXES`): reading it there made every reload start
  // the series from zero and overwrite the samples already taken.
  const readBoot = async (): Promise<[Record<string, unknown> | null, unknown]> => {
    const arming = await readProbeArming(FLAG_KEY);
    return [arming, arming ? await fetchProbeState(RESULT_KEY) : undefined];
  };

  // A retry reads both rows live: the snapshot is frozen at boot.
  const attempt = (live: boolean): void => {
    retry = null;
    const read = live ? readLive() : readBoot();
    void read.then(([arming, previous]) => {
      if (!arming || stopped) return;
      start(planRun(arming, previous, probeWindowId(), Date.now()));
    });
  };

  const start = (run: RunPlan): void => {
    if (run.action === 'skip') {
      if (run.retryInMs !== undefined) retry = setTimeout(() => attempt(true), run.retryInMs);
      return;
    }
    void writeProbeState(FLAG_KEY, run.flag);
    if (run.action === 'finish') return;
    active = true;
    const tracker = new DetachedTracker();
    stopObserver = observeDetached(document.body, tracker);
    const series = run.series;
    let boot = run.resumed;
    let adopted = run.adopted === true;
    let finished = false;
    const finish = (): void => {
      finished = true;
      active = false;
      if (timer) clearInterval(timer);
      timer = null;
      stopObserver?.();
      stopObserver = null;
      if (run.until !== undefined) void writeProbeState(FLAG_KEY, { armed: false });
    };
    const tick = (): void => {
      const at = new Date().toISOString();
      let sample: ProbeSample;
      try {
        sample = { at, dom: domCensus(), paths: pathCensus(), detached: tracker.report(), owners: collectHeapReport() };
        // A value JSON cannot carry would make every later write throw inside
        // writeProbeState, where it is swallowed: the series would freeze silently.
        JSON.stringify(sample);
      } catch (err) {
        sample = { at, error: err instanceof Error ? err.message : String(err) };
      }
      if (boot) sample.boot = true;
      if (adopted) sample.adopted = true;
      boot = false;
      adopted = false;
      series.push(sample);
      void writeProbeState(RESULT_KEY, { samples: series.length, everyMs: run.everyMs, until: run.until, series });
      const done = run.until !== undefined ? Date.now() + run.everyMs > run.until : series.length >= run.samples;
      if (done) finish();
    };
    // The observer above is already counting; the first sample waits for the owners,
    // or the series would begin with a window that holds nothing.
    void loadFeatureWeightSources().catch(() => { /* the other figures still hold */ }).then(() => {
      if (stopped || finished) return;
      tick();
      if (!finished) timer = setInterval(tick, run.everyMs);
    });
  };

  attempt(false);

  // Arming used to be read only at boot, so a flag armed while the app stayed
  // open sat unowned until somebody reloaded (card 17fede3d: armed at 08:35,
  // nobody took it in half an hour). A fresh arming carries no owner yet: every
  // open window hears it, waits a random beat so they do not all claim it at
  // once, then re-reads the live flag; whoever reads it already owned skips.
  const stopListening = subscribeFrames(
    (raw) => {
      const frame = raw as { key?: unknown; value?: unknown } | null;
      if (frame?.key !== FLAG_KEY || stopped || active) return;
      const value = frame.value as { armed?: unknown; owner?: unknown } | null;
      if (value?.armed !== true || value.owner !== undefined) return;
      if (retry) clearTimeout(retry);
      retry = setTimeout(() => attempt(true), Math.floor(Math.random() * LIVE_ARM_JITTER_MS));
    },
    { types: ['ui-state:updated'] },
  );

  return () => {
    stopped = true;
    stopListening();
    if (retry) {
      clearTimeout(retry);
      retry = null;
    }
    stopObserver?.();
    stopObserver = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    delete (window as unknown as { __topicsHeapSnapshot?: typeof heapSnapshot }).__topicsHeapSnapshot;
  };
}
