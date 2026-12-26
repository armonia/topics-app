/**
 * Le corse dei check pre-review, FUORI dalla richiesta che le ha chieste.
 *
 * PERCHE' ESISTE. Il gate girava dentro la `PATCH .../tasks/:id {status:"review"}`
 * e la richiesta durava quanto i comandi: misurato il 13/08, `test:unit` da solo
 * ci mette ~10 minuti su macchina carica, ma la connessione muore a 255,6s netti
 * perche' `idleTimeout` di `Bun.serve` non puo' salire oltre 255 (server.ts lo
 * tiene gia' al massimo). Il client vedeva cadere il socket, la transizione non
 * veniva applicata, e `checks_state` restava «running» per sempre sulla card.
 *
 * LA FORMA. La stessa gia' collaudata qui per `ask_user_question` e
 * `approval_prompt`: la corsa vive nel processo, la richiesta aspetta al massimo
 * una GAMBA e, se non e' finita, risponde «pending» e il client richiama. Nessun
 * socket resta aperto piu' di una gamba, e chi aspetta non e' piu' chi esegue.
 *
 * QUELLO CHE IL REGISTRO GARANTISCE, ed e' il motivo per cui non basta un
 * `void run()` sparso nella rotta:
 *  · UNA corsa per chiave. Dieci gambe della stessa consegna si agganciano alla
 *    stessa promise, non fanno partire dieci giri di test.
 *  · L'esito sopravvive alla gamba. Se il socket cade proprio mentre i comandi
 *    finiscono, la gamba dopo trova il verdetto gia' pronto invece di rifare
 *    dieci minuti di lavoro. La ritenzione e' legata al COMMIT: una consegna
 *    nuova (commit diverso) non eredita mai il verdetto della precedente.
 *  · Una corsa che esplode non lascia una chiave avvelenata: si cancella, e il
 *    tentativo dopo riparte pulito.
 *
 * LA SERIALIZZAZIONE (aggiunta il 18/08). Sei card consegnate nello stesso
 * quarto d'ora lanciavano sei barre di check IN PARALLELO. `test:unit` da solo
 * costa 322 secondi e satura piu' core: sei barre insieme portavano il loadavg
 * a 78,83 su 12 core. Il reviewer non guarda sei card nello stesso secondo, e
 * ritardare la sesta barra non costa niente a nessuno.
 *
 * Con `maxConcurrent` (default 1) il registro tiene un semaforo: chi non trova
 * un posto libero si mette in coda (accodata, non avviata) e si prenota la
 * gamba piu' lunga disponibile. Appena una corsa finisce sblocca la prima della
 * coda. Il comportamento verso l'esterno e' identico: `{pending:true}` fino al
 * verdetto, indipendente dal fatto che la corsa stia girando o aspettando.
 *
 * Il numero di corse in volo e' letto dal dispatcher (via `runningCount()`) per
 * contarle nel freno del dispatch: ogni barra viva vale uno slot perche' satura
 * la stessa CPU che l'agente userebbe.
 *
 * A RUN WAITING ON THE NETWORK GIVES ITS LANE BACK (15/09/2026). Once its local
 * commands are done, a run that only waits for the pull request CI calls
 * `lane.release()`: the first queued run starts, `runningCount()` stops counting
 * it, and the run stays live (`isRunning`, legs answer pending) until its verdict.
 *
 * Quello che il registro NON fa e' sopravvivere a un riavvio del processo: le
 * corse in volo muoiono col server, ed e' per questo che al boot la spia
 * «running» va spenta a mano (vedi `clearStaleChecksRuns` in services/tasks.ts).
 */

/** L'esito di un giro di check: quello che la rotta rimanda all'agente. */
export type ChecksVerdict = { ok: boolean; comment: string };

/**
 * Cosa ha visto UNA gamba: il verdetto se la corsa e' finita, `pending` se sta
 * ancora girando, `null` se la corsa e' morta senza produrre un verdetto (in
 * quel caso il gate non ha misurato niente e non deve scriverne uno).
 */
export type ChecksLeg = ChecksVerdict | { pending: true } | ChecksInterrupted | null;

/**
 * A RUN CUT BY THE SERVER SHUTDOWN, which is neither a verdict nor "no checks".
 *
 * It used to come back as `null`, the same word as "this board declares no
 * checks", and the delivery gate reads that as "go on": a reload with a leg in
 * flight moved the card to review with `checksState: running` and nothing
 * measured. An interrupted run is its own outcome: the delivery answers like a
 * leg still in flight and the card does not move. Like `null` it is not
 * retained: the next leg, after the restart, starts a fresh run.
 */
export type ChecksInterrupted = { interrupted: true; reason?: InterruptReason };

/** Why a round was cut: the server stopping, or the swap brake taking memory back
 *  from the youngest round (`createSwapBrake`), or the card leaving its delivery
 *  (`cancel`). None is a verdict. */
export type InterruptReason = "shutdown" | "swap" | "cancelled";

/** Thrown by the round when the server stops it (`stopReviewChecks`) or the swap
 *  brake kills its tree: the gate turns it into `ChecksInterrupted` instead of the
 *  `null` of a run that blew up. */
export class ChecksInterruptedError extends Error {
  readonly reason: InterruptReason;
  constructor(reason: InterruptReason = "shutdown") {
    super(reason === "swap"
      ? "pre-review checks interrupted for sustained swap: no verdict recorded, the delivery restarts"
      : reason === "cancelled"
        ? "pre-review checks cancelled: the card is no longer being delivered, no verdict recorded"
        : "pre-review checks interrupted by the server shutdown: no verdict recorded");
    this.name = "ChecksInterruptedError";
    this.reason = reason;
  }
}

/** Handed to a run: `release()` gives its lane back while the run stays live.
 *  Idempotent; the gate releases it anyway when the run ends. `signal` aborts
 *  when the run is cancelled: its commands must die before it settles. */
export type ChecksLane = { release(): void; readonly signal: AbortSignal };

type Corsa = {
  commit: string | null;
  offLane: boolean;
  abort: AbortController;
  /** Set only while the run waits for a lane: takes it out of the queue, never started. */
  unqueue: (() => void) | null;
  promise: Promise<ChecksVerdict | ChecksInterrupted | null>;
  verdict: ChecksVerdict | null;
  endedAt: number | null;
};

export type ChecksGate = {
  /**
   * Avvia la corsa (se non c'e' gia') e aspetta al massimo `legMs`.
   * `run` viene chiamata SOLO quando la corsa parte davvero.
   * Se il numero di corse in volo ha raggiunto `maxConcurrent`, la corsa e'
   * accodata: la risposta resta `{pending:true}` fino a quando un posto si
   * libera e il giro finisce.
   */
  leg(key: string, opts: {
    commit: string | null;
    legMs: number;
    run: (lane: ChecksLane) => Promise<ChecksVerdict | null>;
  }): Promise<ChecksLeg>;
  /** C'e' una corsa viva (girando o accodata) su questa chiave? (sonde e test) */
  isRunning(key: string): boolean;
  /** The registry holds this key at all: a live run OR a retained verdict.
   *  `false` = the next leg opens a NEW delivery, which is when the branch is
   *  realigned on main before anything is measured (see `runChecksGate`). */
  known(key: string): boolean;
  /** A live run that gave its lane back: it waits on the network, not on a CPU. */
  isOffLane(key: string): boolean;
  /** A finished run for THIS commit is retained: the same delivery, asked again. */
  verdictFor(key: string, commit: string | null): boolean;
  /** Drops a FINISHED run of this key, so the next leg measures again; a live run is never touched. */
  forget(key: string): void;
  /**
   * Ends the live run of this key without a verdict: one still queued never
   * starts, one running gets its signal aborted. Resolves once the run is OVER,
   * so the caller can remove the checkout it was reading. A finished run keeps
   * its verdict: the same delivery asked again still finds it.
   */
  cancel(key: string): Promise<void>;
  /**
   * Quante corse stanno GIRANDO adesso (non conteggiate quelle in coda).
   * Letto dal dispatcher per includere le barre di check nel freno del dispatch:
   * ogni barra viva vale uno slot di capacita'.
   */
  runningCount(): number;
};

/**
 * Quanto una richiesta aspetta prima di rispondere «sta ancora girando».
 * Venticinque secondi come le gambe di `ask_user_question`: abbastanza corte da
 * non avvicinarsi mai al tetto di Bun, abbastanza lunghe da non trasformare un
 * gate di dieci minuti in una raffica di richieste.
 */
export const CHECKS_LEG_MS = 25_000;

/**
 * Il tetto di una gamba, comunque la chieda il client. `idleTimeout` di
 * `Bun.serve` non puo' superare 255s: una gamba che ci si avvicina rimette in
 * piedi esattamente il guasto che questo modulo esiste per chiudere.
 */
export const CHECKS_LEG_MS_MAX = 120_000;

/** La gamba chiesta dal client, riportata dentro i limiti. */
export function clampLegMs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return CHECKS_LEG_MS;
  return Math.min(Math.max(Math.round(raw), 100), CHECKS_LEG_MS_MAX);
}

/** Quanto un verdetto resta disponibile a chi torna dopo che la corsa e' finita. */
export const CHECKS_RESULT_RETAIN_MS = 5 * 60_000;

/**
 * Quante barre possono girare IN PARALLELO di default.
 *
 * UNO, non piu'. La barra completa (`typecheck + lint + deadcode + emdash +
 * migrations + test:unit`) satura piu' core per centinaia di secondi: sei barre
 * insieme sul 18/08 hanno portato il loadavg a 78,83 su 12 core. Il reviewer
 * non apre sei card nello stesso secondo, quindi ritardare la sesta non ha
 * nessun costo visibile.
 *
 * Chi vuole parallelismo esplicito puo' passare `maxConcurrent > 1` a
 * `createChecksGate`, ma il default conservativo vale per tutte le installazioni
 * nuove senza richiedere nessuna configurazione.
 */
export const DEFAULT_MAX_CONCURRENT_CHECKS = 1;

export function createChecksGate(opts: {
  retainMs?: number;
  now?: () => number;
  /**
   * Quante corse possono girare IN PARALLELO. Le corse oltre questa soglia
   * vengono accodate: si avviano nell'ordine in cui sono arrivate, appena un
   * posto si libera. Il default e' 1 (barre serializzate).
   */
  maxConcurrent?: number;
} = {}): ChecksGate {
  const retainMs = opts.retainMs ?? CHECKS_RESULT_RETAIN_MS;
  const now = opts.now ?? Date.now;
  const maxConcurrent = Math.max(1, opts.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_CHECKS);
  const corse = new Map<string, Corsa>();
  // Chiavi delle corse che stanno GIRANDO adesso (non in coda).
  let activeCount = 0;
  // Coda di chi aspetta un posto: risolto con il verdetto della propria corsa
  // appena il semaforo si libera.
  const coda: Array<() => void> = [];

  /** Sblocca il prossimo in coda, se c'e' posto. */
  function drain(): void {
    while (activeCount < maxConcurrent && coda.length > 0) {
      const next = coda.shift()!;
      next();
    }
  }

  function start(key: string, commit: string | null, run: (lane: ChecksLane) => Promise<ChecksVerdict | null>): Corsa {
    const abort = new AbortController();
    const corsa: Corsa = { commit, offLane: false, abort, unqueue: null, promise: Promise.resolve(null), verdict: null, endedAt: null };
    // Il wrapper non rigetta MAI: una promise memorizzata che nessuno sta
    // aspettando (la gamba puo' essere gia' scaduta) e che rigetta diventa un
    // unhandled rejection, cioe' un processo che muore per un test rosso.
    corsa.promise = new Promise<ChecksVerdict | ChecksInterrupted | null>((resolveCorsa) => {
      const execute = () => {
        corsa.unqueue = null;
        activeCount += 1;
        let holding = true;
        const lane: ChecksLane = {
          signal: abort.signal,
          release() {
            if (!holding) return;
            holding = false;
            corsa.offLane = true;
            activeCount -= 1;
            drain();
          },
        };
        (async () => {
          try {
            const verdict = await run(lane);
            corsa.verdict = verdict;
            corsa.endedAt = now();
            if (!verdict) corse.delete(key); // niente verdetto = niente da ricordare
            resolveCorsa(verdict);
          } catch (err) {
            corsa.endedAt = now();
            corse.delete(key);
            // Whatever a cancelled run died of, the cancel is the reason.
            const reason = abort.signal.aborted ? "cancelled" : err instanceof ChecksInterruptedError ? err.reason : null;
            if (reason) {
              console.warn(reason === "swap"
                ? `[checks-gate] run ${key} interrupted for sustained swap: no verdict, the delivery restarts`
                : reason === "cancelled"
                  ? `[checks-gate] run ${key} cancelled: the card is no longer being delivered`
                  : `[checks-gate] run ${key} interrupted by the shutdown: no verdict`);
              resolveCorsa({ interrupted: true, reason });
              return;
            }
            console.error(`[checks-gate] corsa ${key} esplosa`, err);
            resolveCorsa(null);
          } finally {
            lane.release();
          }
        })();
      };

      if (activeCount < maxConcurrent) {
        // Posto subito disponibile.
        execute();
      } else {
        // Posto pieno: si accoda. La corsa non e' ancora partita, ma esiste
        // gia' nel registro (corse.set sotto), cosi' le gambe che arrivano nel
        // frattempo si agganciano alla stessa promise invece di creare doppioni.
        coda.push(execute);
        corsa.unqueue = () => {
          coda.splice(coda.indexOf(execute), 1);
          corsa.endedAt = now();
          corse.delete(key);
          console.warn(`[checks-gate] run ${key} cancelled in the queue: it never started`);
          resolveCorsa({ interrupted: true, reason: "cancelled" });
        };
      }
    });
    corse.set(key, corsa);
    return corsa;
  }

  return {
    runningCount() {
      return activeCount;
    },
    isRunning(key) {
      const corsa = corse.get(key);
      return !!corsa && corsa.endedAt === null;
    },
    known(key) {
      return corse.has(key);
    },
    isOffLane(key) {
      const corsa = corse.get(key);
      return !!corsa && corsa.endedAt === null && corsa.offLane;
    },
    verdictFor(key, commit) {
      const corsa = corse.get(key);
      return !!corsa && corsa.endedAt !== null && corsa.commit === commit;
    },
    forget(key) {
      const corsa = corse.get(key);
      if (corsa && corsa.endedAt !== null) corse.delete(key);
    },
    async cancel(key) {
      const corsa = corse.get(key);
      if (!corsa || corsa.endedAt !== null) return;
      corsa.abort.abort();
      corsa.unqueue?.();
      await corsa.promise;
    },
    async leg(key, { commit, legMs, run }) {
      let corsa = corse.get(key);
      // Il verdetto vale per il commit su cui e' stato misurato, e non piu' a
      // lungo di `retainMs`: oltre, un agente che riconsegna la stessa cosa si
      // merita una misura fresca invece di un timbro vecchio.
      if (corsa && corsa.endedAt !== null
        && (corsa.commit !== commit || now() - corsa.endedAt > retainMs)) {
        corse.delete(key);
        corsa = undefined;
      }
      // Una corsa VIVA non si scarta mai, nemmeno se il commit e' cambiato:
      // ammazzarla a meta' significherebbe due giri di test in parallelo sullo
      // stesso worktree, che si disturbano a vicenda.
      if (corsa && corsa.endedAt !== null && corsa.verdict) return corsa.verdict;
      if (!corsa) corsa = start(key, commit, run);

      let timer: ReturnType<typeof setTimeout> | null = null;
      const gamba = new Promise<ChecksLeg>((resolve) => {
        timer = setTimeout(() => resolve({ pending: true }), legMs);
      });
      let got: ChecksLeg;
      try {
        got = await Promise.race([corsa.promise, gamba]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      // A VERDICT BELONGS TO THE COMMIT IT MEASURED. A leg that joined a live
      // run of an older head must not carry that run's verdict (nor its `null`)
      // out as its own: the card would enter review, and land, on a commit that
      // no check has seen. Since 15/09/2026 a run can stay live for an hour
      // waiting on the pull request CI, so the head moving under it is no longer
      // rare. The leg answers pending; the next one finds the old run ended on
      // another commit, drops it and starts a run on the current head.
      if (corsa.commit !== commit && (got === null || "ok" in got)) return { pending: true };
      return got;
    },
  };
}
