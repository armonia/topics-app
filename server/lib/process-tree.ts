/**
 * Uccidere un albero di processi senza lasciare nipoti.
 *
 * PERCHE' STA IN `lib/` E NON IN `routes/processes.ts`, dove e' nato. Quel
 * modulo e' una rotta con effetti collaterali all'import: legge lo stato da
 * disco (`loadState`), crea `.state/`, riadotta pid veri e fa partire i timer
 * del detector. Chi vuole solo la primitiva (il tool `bash` del runtime nativo,
 * i checks pre-review) non puo' pagare tutto questo per una funzione pura di
 * segnali, e finora infatti non la usava: chiamava `proc.kill()` sul figlio
 * diretto e lasciava vivo chi ascoltava sulla porta.
 *
 * Qui dentro non si importa niente del progetto. Solo `Bun` e `process`, che il
 * runtime ha gia' globali.
 */
import { SPAWN_TIMEOUT, spawnBounded } from "../../scripts/lib/git/bounded-spawn";
import { recordServerSpawn } from "../../scripts/lib/bridge/spawn-metrics";

// Cached process table (ppid → child pids). ONE `ps` snapshot replaces the old
// recursive `pgrep -P` storm, which spawned one process per tree node, per
// session, every detector cycle (and per script on every GET /api/scripts) — a
// real subprocess/CPU drain that contended with the renderer. Refreshed at most
// every PROC_TABLE_TTL; all getDescendantPids calls in a cycle share it.
let _procTableAt = 0;
let _childrenByPpid: Map<number, number[]> = new Map();
const PROC_TABLE_TTL = 2000;

/** A `ps` that does not answer within this is dropped: the table is a cache, the previous one stays. */
export const PROC_TABLE_DEADLINE_MS = 5_000;

/**
 * Runs `argv` and returns its stdout, or "" past the deadline.
 *
 * It does NOT go through `spawnBounded`: that one starts a detached group and
 * its deadline signals the whole group, a registry of live groups is scanned on
 * every spawn, and under a load of hundreds (2026-12-21) the loop stood still
 * 113 s inside `process.kill` (`_kill` 100% of the stall) on this very `ps`. A
 * plain child, one SIGKILL to that single pid, and no await on its pipe after
 * the deadline: nothing here can hold the loop.
 */
export async function readProcTableText(argv: string[], deadlineMs = PROC_TABLE_DEADLINE_MS): Promise<string> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: deadlineMs, killSignal: "SIGKILL" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } resolve(""); }, deadlineMs);
  });
  try {
    return await Promise.race([new Response(proc.stdout).text(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// One `ps` at a time: under load the detector, the kill paths and the routes
// used to start one each, and every stuck one made the next more likely.
let _inflight: Promise<Map<number, number[]>> | null = null;
let _inflightFresh = false;

async function loadProcTable(): Promise<Map<number, number[]>> {
  const children = new Map<number, number[]>();
  try {
    recordServerSpawn("other", "processTreeSnapshot");
    const text = await readProcTableText(["ps", "-axo", "pid=,ppid="]);
    if (!text) return _childrenByPpid; // timeout or empty: keep the previous table
    for (const line of text.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = +m[1], ppid = +m[2];
      const arr = children.get(ppid);
      if (arr) arr.push(pid); else children.set(ppid, [pid]);
    }
    _childrenByPpid = children;
    _procTableAt = Date.now();
  } catch { /* keep the previous table on transient failure */ }
  return _childrenByPpid;
}

async function getProcTable(fresh = false): Promise<Map<number, number[]>> {
  const now = Date.now();
  if (!fresh && now - _procTableAt < PROC_TABLE_TTL && _childrenByPpid.size) return _childrenByPpid;
  // A fresh caller must not take a snapshot started before it asked.
  if (_inflight && (!fresh || _inflightFresh)) return _inflight;
  _inflightFresh = fresh;
  const p = loadProcTable().finally(() => { if (_inflight === p) _inflight = null; });
  _inflight = p;
  return p;
}

/**
 * `fresh: true` = ristampa la tabella dei processi invece di riusarne una vecchia
 * fino a 2 secondi.
 *
 * La cache esiste per il DETECTOR, che gira ogni pochi secondi e non ha fretta.
 * Chi sta per uccidere un albero sì: un discendente nato dentro quella finestra
 * (ed è la finestra in cui nascono — si spegne un server proprio mentre sta
 * finendo di tirare su i suoi lavoratori) non compare nella tabella vecchia, non
 * riceve nessun segnale e resta vivo con la sua porta occupata. Una `ps` in più
 * per ogni kill è un prezzo che si paga volentieri.
 */
export async function getDescendantPids(pid: number, opts?: { fresh?: boolean }): Promise<Set<number>> {
  const children = await getProcTable(opts?.fresh === true);
  const out = new Set<number>([pid]);
  const stack = [pid];
  while (stack.length) {
    const p = stack.pop()!;
    for (const c of children.get(p) ?? []) {
      if (!out.has(c)) { out.add(c); stack.push(c); }
    }
  }
  return out;
}

/**
 * Per-pid identity snapshot (`pid → lstart`) for the delayed-SIGKILL guard.
 * A PID can be recycled by the OS within the 5s SIGTERM→SIGKILL grace; killing
 * by number alone could then SIGKILL an unrelated fresh process. The start
 * timestamp disambiguates: a reused pid has a different lstart.
 */
export async function getPidStartTimes(pids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!pids.length) return out;
  try {
    const proc = spawnBounded(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], { stdout: "pipe", stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query });
    const text = await new Response(proc.stdout).text();
    await proc.exited;
    for (const line of text.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m) out.set(+m[1], m[2]);
    }
  } catch { /* transient ps failure → empty map → the guard skips the SIGKILL */ }
  return out;
}

/**
 * SIGTERM a un pid e a tutti i suoi DISCENDENTI, poi un SIGKILL protetto
 * dall'identita' dopo la grazia.
 *
 * PERCHE' ESPORTATA. Chi spawna `bun run dev` non uccide il server: quel figlio
 * e' un lanciatore, e chi ASCOLTA sulla porta e' un suo discendente. Un
 * `proc.kill()` sul solo wrapper lascia il vero server in piedi con la porta
 * occupata — e' cosi' che il pool delle anteprime si prosciugava, finche' una
 * card in review non aveva piu' una porta su cui nascere. La stessa forma della
 * strada di Stop del pannello (`killRunningScript`) e dello sweep delle shell:
 * discendenti, SIGTERM, poi SIGKILL solo su chi e' ancora la STESSA incarnazione
 * (un pid puo' essere riciclato dentro i 5 secondi di grazia).
 *
 * Non lancia mai: chiuderne uno solo e' meglio di non chiuderne nessuno.
 */
export interface KillTreeDeps {
  /** L'albero da colpire. Deve leggere una tabella FRESCA (vedi sotto). */
  descendants(pid: number): Promise<Set<number>>;
  startTimes(pids: number[]): Promise<Map<number, string>>;
  signal(pid: number, sig: "SIGTERM" | "SIGKILL"): void;
  /** Ritorna la maniglia del timer: chi la usa deve poterla staccare dal loop. */
  defer(fn: () => void, ms: number): { unref?: () => void };
}

/**
 * `group: true` for a root spawned `detached` (its own process group): the
 * group is signalled too. The descendants are a snapshot, and a child forked
 * after it is not in it: on macOS `sh -lc` sources the login profile and forks
 * its command AFTER the `ps`, so the SIGTERM killed the shell alone and the
 * command lived on under pid 1 holding the pipe the round reads, and its memory
 * (seen 15/09/2026: `sleep 120` with ppid 1, the swap-brake route test red 4 of
 * 4). A grandchild reparented before the snapshot is not in it either. Every
 * one of them is still in the group. Without `detached` the pid leads no group
 * and the group signal fails harmlessly.
 */
export interface KillTreeOpts { group?: boolean }

/** Il corpo di `killProcessTree`, con le primitive iniettate (test). */
export async function killProcessTreeWith(pid: number, graceMs: number, deps: KillTreeDeps, opts?: KillTreeOpts): Promise<void> {
  if (!pid || pid <= 0) return;
  let pids: number[];
  try {
    pids = [...await deps.descendants(pid)];
  } catch {
    pids = [pid];
  }
  if (!pids.includes(pid)) pids.push(pid);
  // L'identita' si cattura PRIMA del segnale: dopo la grazia il numero da solo
  // puo' essere di un altro processo.
  const identity = await deps.startTimes(pids);
  for (const p of pids) { try { deps.signal(p, "SIGTERM"); } catch { /* gia' morto */ } }
  if (opts?.group) { try { deps.signal(-pid, "SIGTERM"); } catch { /* no group left */ } }
  // UNREF. Il SIGKILL ritardato è una cortesia, non un impegno: un timer
  // referenziato tiene sveglio l'event loop per tutta la grazia a OGNI chiamata,
  // e `teardownAll()` allo spegnimento ne accende uno per anteprima — cinque
  // secondi di ritardo sullo shutdown per un segnale che, se il processo se ne
  // va prima, non serviva a nessuno.
  const timer = deps.defer(async () => {
    const still = await deps.startTimes(pids);
    for (const p of pids) {
      const then = identity.get(p);
      if (then && still.get(p) === then) {
        try { deps.signal(p, "SIGKILL"); } catch { /* uscito nel grace */ }
      }
    }
    // The group id is the leader's pid: skip it only when that pid now belongs
    // to another process. A leader gone with members left is the orphan case.
    const leader = identity.get(pid);
    if (opts?.group && !(leader && still.has(pid) && still.get(pid) !== leader)) {
      try { deps.signal(-pid, "SIGKILL"); } catch { /* the group is gone */ }
    }
  }, graceMs);
  timer.unref?.();
}

export async function killProcessTree(pid: number, graceMs = 5000, opts?: KillTreeOpts): Promise<void> {
  return killProcessTreeWith(pid, graceMs, {
    // FRESCA: un discendente nato negli ultimi 2 secondi non sta nella tabella
    // in cache, e senza questa riga non riceveva nessun segnale.
    descendants: (p) => getDescendantPids(p, { fresh: true }),
    startTimes: getPidStartTimes,
    signal: (p, sig) => { process.kill(p, sig); },
    defer: (fn, ms) => setTimeout(fn, ms),
  }, opts);
}
