// Review-ready previews: spin up a live preview server from a task's worktree
// when it reaches review, point the task's output_url at the LOCAL deep-link
// (never a prod URL for undeployed code), attach a screenshot as evidence, and
// tear the server down when the task lands or is closed.
//
// Design (v1, 2026-07-20 — Attilio):
//   • ONE preview server per task, on demand, from the task's own branch
//     worktree (its cwd). No multi-branch merge-preview (overkill for v1).
//   • Port from a small pool (default 3400–3450), one per live preview.
//   • The command comes from the host (env override or a package.json heuristic)
//     via the injected `resolveCommand` — this module owns the LIFECYCLE only
//     (port pick, spawn, health-wait, screenshot orchestration, teardown), so
//     it stays pure and unit-testable with injected spawn/probe/screenshot.
//   • MAI un URL di prod: if we can't boot a preview and the task already carries
//     a non-local output_url, we CLEAR it and leave a review-note — the defect
//     that started this work (every output_url pointed at prod without the code).
//   • The screenshot + status land as `review-note` comments, a channel that does
//     NOT wake the agent (unlike a human POST /comments, which reject+resumes).
//
// v2 (2026-08-11 — due cancelli, dopo il rilievo «24 card su 47 mostrano due
// immagini che non sono il loro lavoro»):
//   • IDENTITÀ — «qualcuno risponde sulla porta» non vuol dire «è il mio
//     server». Le prime porte del pool erano occupate da due dev server di un
//     ALTRO progetto e 10 card hanno fotografato la sua pagina di login. Chi
//     ASCOLTA sulla porta dev'essere il figlio spawnato (o un suo discendente,
//     riconosciuto dal cwd = worktree del task): `listenerPid` + `processCwd`.
//     Non verificabile ⇒ per il RIUSO di un url altrui si rifiuta, per il
//     proprio figlio (vivo, appena spawnato) si accetta e si logga.
//   • CONTENUTO — un placeholder o un errore non è evidenza. 14 card hanno
//     fotografato il 503 «Bundle not built yet» di un worktree senza `public/`.
//     Si guarda la pagina PRIMA di fotografarla (`fetchPage`), e se non è
//     evidenza si AZZERA l'anteprima e si scrive perché.

import { join } from "path";
import net from "net";
import os from "os";
import { chatSourceId, createChatPreviews, isChatSource, CHAT_SOURCE_PREFIX } from "./preview-chat";
import { holdsOwnEvidence } from "./preview-own-evidence";
import { createPreviewIdle, type PreviewIdleDeps } from "./preview-idle";
import { NO_RELEVANT_PAGE } from "../../shared/preview-view";

/**
 * Every note about the preview opens with this, and that is what makes them ONE
 * slot instead of a pile.
 *
 * The manager runs again on every review transition and on every comment with
 * attachments, and each run appended a new note. Worse, the screenshot always
 * writes the same file (`<taskId8>.png`), so the OLD notes ended up showing the
 * NEW image: the thread did not just grow, it lied about what the card looked
 * like at the time. One shared prefix lets the store replace the previous note
 * instead of stacking another, which is why all four messages start with it,
 * the failures included.
 */
export { chatSourceId };
export const PREVIEW_NOTE_PREFIX = "Anteprima:";

/**
 * The openings this slot used BEFORE it was a slot.
 *
 * A card already carrying a note written by yesterday's code did not recognise
 * today's wording as the same thing, so the two sat one under the other: the
 * exact duplicate the slot exists to remove, reintroduced by the rewording that
 * created the slot. Measured on a035f945 and b673a253 within an hour of
 * shipping it. These stay listed until no card carries one.
 */
export const LEGACY_PREVIEW_PREFIXES = [
  "Anteprima viva",
  "Anteprima non allegata",
  "⚠️ Nessuna anteprima allegata",
  "⚠️ output_url rimosso",
];

/** Every opening this slot answers to. */
export const PREVIEW_NOTE_SLOT = [PREVIEW_NOTE_PREFIX, ...LEGACY_PREVIEW_PREFIXES];

/**
 * D20 writer note: its OWN slot, separate from `PREVIEW_NOTE_SLOT` above. The
 * two report on different things (one the card's own thumbnail, this one the
 * `visual-proof.json` `check-design-system` reads), so one replacing the
 * other would erase whichever ran second.
 */
export const VISUAL_PROOF_NOTE_PREFIX = "Prova visiva D20:";
export const VISUAL_PROOF_NOTE_SLOT = [VISUAL_PROOF_NOTE_PREFIX];

/** The task's branch worktree — the cwd the preview server runs in. */
export interface PreviewWorktree {
  id: string;
  absPath: string;
  branchName: string | null;
  projectId: string;
  mode: string;
}

/** Minimal handle over a spawned child (injectable so tests never spawn). */
export interface PreviewProcess {
  readonly pid: number | null;
  /** True while the process is still running. */
  alive(): boolean;
  kill(): void;
  /**
   * The last lines the child wrote (stdout+stderr), to say WHY it died. Without
   * them a preview that fails to start boiled down to "did not answer" and
   * nobody could tell missing dependencies from a broken build from an ignored
   * port. Optional: test handles have no output.
   */
  tail?(): string;
}

export interface PreviewCommand {
  /** argv to spawn (e.g. ["bun", "run", "dev"]). `{port}` in an argument becomes the chosen port. */
  cmd: string[];
  /**
   * Steps to run in the worktree BEFORE the spawn, one after the other (e.g.
   * installing dependencies). A worktree is born without `node_modules` and
   * without a built bundle: spawning `dev` directly died there, and the 40 s
   * wait mistook it for "slow". A failing step ends the boot with its output
   * in the reason.
   */
  prepare?: string[][];
  /**
   * A file the preview command writes its real deep-link path into (`/` + query),
   * once it has something specific to show. `{port}` in it becomes the chosen
   * port. The manager exports it as `PREVIEW_DEEP_LINK_FILE`, waits for it after
   * the server answers, and falls back to `deepLinkPath` when it never appears.
   * It exists because the page worth photographing can depend on data the command
   * creates at boot (an example topic with a fresh id), so no fixed path fits.
   */
  deepLinkFile?: string;
  /** Cap for each `prepare` step, ms. Default 300000. */
  prepareTimeoutMs?: number;
  /** How long to wait for the server to answer, ms. Default: the manager's. */
  readyTimeoutMs?: number;
  /** Path appended to http://localhost:<port> for the deep-link (default "/"). */
  deepLinkPath: string;
  /** Extra env for the child (merged over PORT). */
  env?: Record<string, string>;
}

export interface PreviewManagerDeps extends PreviewIdleDeps {
  /** Resolve the task's branch worktree, or null (no worktree ⇒ no preview). */
  worktreeOf(taskId: string): PreviewWorktree | null;
  /**
   * The worktree a CHAT works in, or null (no worktree, or the chat works in the
   * live checkout: there the real app is already the preview). Optional: absent
   * ⇒ chat previews are off.
   */
  worktreeOfTopic?(topicId: string): PreviewWorktree | null;
  /**
   * True when the chat's worktree diff touches interface files. Only asked for
   * the automatic start at the end of a turn; the button skips it. Absent ⇒ the
   * automatic start never fires.
   */
  touchesInterface?(wt: PreviewWorktree): Promise<boolean>;
  /** A service message in the chat (outcome of a chat preview). Absent ⇒ silent. */
  postChatMessage?(topicId: string, args: { content: string; media?: string[] }): void;
  /**
   * Decide HOW to start the preview for this worktree: argv + deep-link path.
   * null ⇒ this project can't be previewed (no start script / no override) —
   * the manager then skips spin-up and only enforces the no-prod-url guard.
   */
  resolveCommand(taskId: string, wt: PreviewWorktree): PreviewCommand | null;
  /** Spawn the command detached in `cwd` with `env`. Injected for tests. */
  spawn(cmd: string[], opts: { cwd: string; env: Record<string, string> }): PreviewProcess;
  /**
   * Runs one `prepare` step to completion. `ok` = exit 0 within the cap; `tail`
   * = the last lines of output. Absent => steps are skipped (the boot goes on
   * anyway, as before).
   */
  runStep?(cmd: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal }): Promise<{ ok: boolean; tail: string }>;
  /** Reads the deep-link file of `PreviewCommand.deepLinkFile`: its trimmed text, or null when absent. */
  readDeepLink?(file: string): string | null;
  /**
   * HTTP GET a url; resolve true if the server answered (any status).
   * NON è una prova d'identità: dice solo che la porta parla. Vedi
   * `listenerPid`/`processCwd` per «e chi parla è il mio server?».
   */
  probe(url: string): Promise<boolean>;
  /**
   * PID del processo che ASCOLTA su `port` (loopback), null se sconosciuto
   * (nessun listener, oppure il sistema non sa dirlo). Iniettabile: i test
   * non hanno processi veri.
   */
  listenerPid?(port: number): Promise<number | null>;
  /**
   * cwd del processo `pid`, null se sconosciuto. Serve perché il figlio che
   * spawniamo (`bun run dev`) di solito NON è quello che ascolta: ascolta un
   * suo discendente, che però eredita il cwd = worktree del task.
   */
  processCwd?(pid: number): Promise<string | null>;
  /**
   * Il path CANONICO di una cartella, symlink risolti. Serve al cancello
   * d'identità e non è un dettaglio: `lsof` risponde sempre col path REALE,
   * mentre il worktree porta con sé il path con cui è stato creato. Su macOS
   * `/tmp` è un link a `/private/tmp`, quindi le due stringhe divergono per la
   * stessa cartella e l'anteprima appena avviata veniva scambiata per un
   * processo estraneo e uccisa. Assente ⇒ confronto fra stringhe (il vecchio
   * comportamento).
   */
  realPath?(p: string): Promise<string | null>;
  /**
   * Scarica la pagina per il cancello sul CONTENUTO: `{ status, body }`, o
   * null se irraggiungibile. Assente ⇒ cancello disattivato (si fotografa).
   */
  fetchPage?(url: string): Promise<{ status: number; body: string } | null>;
  /** True when the captured file is too uniform to be showing anything.
   *  Injected so the tests never touch the filesystem. */
  blankShot?(path: string): boolean;
  /**
   * True when the RENDERED page is the app's own empty shell ("Welcome to
   * Topics", no items in the sidebar) rather than the work the card claims.
   * `blankShot` reads the PNG bytes and cannot tell: the shell is a real,
   * dense screen (text, icons, borders), not a flat colour — it just shows
   * nothing about THIS task. Reading the DOM is the only seam that can tell
   * the two apart, so this reads the page, not the image. Absent ⇒ this
   * specific gate is off (the byte-density one above still runs).
   */
  emptyAppShell?(url: string): Promise<boolean>;
  /** Render a PNG of `url` at `width` px to `outPath`. Best-effort → boolean. */
  screenshot(url: string, outPath: string, opts: { width: number }): Promise<boolean>;
  /**
   * D20, visual proof: best-effort writes the `visual-proof.json` entry
   * (375/768/1440/3440 px) for every `.tsx` the task's branch touches under
   * the consumer's declared UI roots — the file `check-design-system --base`
   * reads instead of the old `--changed ""` placeholder. Called whenever
   * `needsVisualProof` says there is something to prove, even when the
   * thumbnail question is answered separately (own evidence kept, placeholder
   * page, blank shot): `url` is `null` when no page worth photographing was
   * reachable, and `unavailableReason` says why, for the caller to leave a
   * note instead of silently doing nothing. Absent ⇒ off (no proof written).
   */
  writeVisualProof?(args: { taskId: string; wt: PreviewWorktree; url: string | null; unavailableReason?: string }): Promise<{ failure: string } | void>;
  /**
   * Cheap precheck (no boot, no screenshot): does this worktree touch any
   * `.tsx` under the D20 UI roots since its base branch? Decides whether a
   * card with its own durable evidence, or one whose live page never came up
   * usefully, still needs a `url` resolved JUST to feed `writeVisualProof`.
   * Absent ⇒ never (no behaviour change for a host that doesn't wire D20).
   */
  needsVisualProof?(taskId: string, wt: PreviewWorktree): boolean;
  /**
   * Why the last capture produced nothing, in one line. A machine with no
   * browser installed failed mute, and the card reached review with no photo
   * and no reason: a board that requires one then parks it for ever.
   */
  screenshotFailure?(): string | null;
  /** The task's current output_url (to detect a prod URL we must not keep). */
  currentOutputUrl(taskId: string): string | null;
  setOutputUrl(taskId: string, url: string | null): void;
  /** Path assoluto dell'anteprima; stringa blank = AZZERA (evidenza ritirata). */
  setPreviewImage(taskId: string, absPath: string): void;
  /** The card's CURRENT preview image; absent ⇒ always overwrite, as before. */
  currentPreviewImage?(taskId: string): string | null;
  previewEvidenceExists?(path: string): boolean;
  /**
   * Toglie l'anteprima e scrive sulla CARD perché — lo stato che la nota nel
   * thread non sa aggiornare (`shared/preview-retirement.ts`). Opzionale: se
   * l'host non lo fornisce si ricade su `setPreviewImage(taskId, "")`, cioè il
   * comportamento di prima.
   */
  retirePreview?(taskId: string, reason: string): void;
  /** Add a `review-note` comment (does NOT wake the agent).
   *  `replaces`: a content prefix whose previous notes (same author, same
   *  kind) are removed before writing, so a state note is ONE slot, not a pile. */
  /**
   * Una riga nel thread della card.
   *
   * `kind` decide DOVE finisce, e non è cosmetica: `review-note` sta in
   * evidenza (è una cosa che una persona deve leggere), `service` cade nel
   * raggruppamento che il thread già fa. La distinzione serve perché la stessa
   * frase può essere una scoperta o una condizione strutturale — vedi
   * `prepareForReview`.
   */
  addReviewNote(taskId: string, args: { content: string; media?: string[]; kind?: "review-note" | "service"; replaces?: string | string[] }): void;
  /** Surface the preview in the Processes panel (Stop button + logs). Optional. */
  registerProcess?(entry: { taskId: string; port: number; pid: number | null; command: string; cwd: string }): void;
  unregisterProcess?(taskId: string): void;
  /**
   * Chiude un pid E TUTTI I SUOI DISCENDENTI (SIGTERM, poi un SIGKILL protetto
   * dall'identita').
   *
   * NON e' un lusso: chi spawniamo e' `bun run dev`, un LANCIATORE, e chi
   * ascolta sulla porta e' un suo discendente. `proc.kill()` sul solo wrapper
   * lasciava il server vivo con la porta occupata, e il pool si prosciugava
   * finche' una card in review non aveva piu' una porta su cui nascere.
   * Assente ⇒ si ricade sul solo `proc.kill()` (il comportamento vecchio).
   */
  killTree?(pid: number): Promise<void>;
  /**
   * I worktree che questa macchina conosce, path assoluti. Serve alla spazzata
   * d'avvio: un processo che ascolta su una porta del pool e ha per cwd un
   * worktree e' un'anteprima rimasta indietro da un server morto, e nessuno
   * l'avrebbe mai ritirata. Assente ⇒ la spazzata non fa niente (non si uccide
   * mai un processo che non si e' saputo riconoscere).
   */
  knownWorktreePaths?(): string[];
  /**
   * I pid che QUALCUN ALTRO su questa macchina rivendica, e i loro discendenti.
   *
   * La spazzata riconosce un residuo dal cwd — «ascolta su una porta del pool e
   * sta in un worktree conosciuto» — e un dev server che un agente ha acceso nel
   * SUO worktree con `run_script` risponde parola per parola a quella
   * descrizione. Il pannello Processi sa già chi è (pid, cwd, bottone Stop): non
   * consultarlo significava che la spazzata non poteva distinguere il lavoro di
   * un agente da un rifiuto di un server morto, e sbagliare qui uccide un
   * processo vivo che qualcuno sta guardando.
   *
   * Assente ⇒ non si protegge nessuno (il comportamento vecchio).
   */
  protectedPids?(): Promise<Set<number>> | Set<number>;
  /** Dir for screenshots (allowlisted): <APP_DATA_DIR>/media/task-previews. */
  mediaDir: string;
  /** Ensure `mediaDir` exists (injected so tests skip real fs). */
  ensureMediaDir(): void;
  /** [low, high] inclusive pool. Default [3400, 3450]. */
  portRange?: [number, number];
  /** Idle time after which a chat's preview is switched off, ms. Default 30 minutes. */
  chatIdleMs?: number;
  /** Cap on live chat previews (cards are not counted). Default 2. */
  maxChatPreviews?: number;
  /** Same admission as the cards (memory floor): a sentence when a new chat preview must not start, else null. */
  admitChatPreview?(): string | null;
  /** Ms to wait for the server to answer before giving up. Default 40000. */
  readyTimeoutMs?: number;
  /** Poll interval while waiting for readiness. Default 500. */
  readyPollMs?: number;
  /** True if `port` is free to bind. Default: a real TCP connect probe. */
  portFree?(port: number): Promise<boolean>;
  now?(): number;
  sleep?(ms: number): Promise<void>;
  log?(msg: string, err?: unknown): void;
}

interface LivePreview {
  /** The source id (task or chat), kept under its historical name for `list()`. */
  taskId: string;
  port: number;
  url: string;
  proc: PreviewProcess;
  worktreePath: string;
  startedAt: number;
}

/**
 * `explain: true` = l'ha chiesto una PERSONA («Ricattura evidenza» su una card
 * già in review), non la consegna. Cambia una cosa sola, e per un motivo: chi ha
 * cliccato deve ricevere una risposta comunque, quindi anche il ramo «niente
 * anteprima possibile» — che alla consegna resta muto per non mettere un ⚠️ su
 * ogni card senza superficie — qui scrive la sua review-note col motivo.
 */
export interface PrepareOptions {
  explain?: boolean;
  /**
   * Aborted at the caller's deadline. Kills the server THIS run started, whether
   * it is still booting or already registered, and stops the run before it
   * registers a server or writes the proof. `abortSettled(signal)` waits for that kill.
   */
  signal?: AbortSignal;
}

export interface ChatPreviewOptions {
  /** Started by the end of a turn, not by the button: gated on interface files and silent on "no". */
  auto?: boolean;
}

export interface PreviewManager {
  /**
   * Full delivery flow: (re)use or boot the preview, set output_url to the local
   * deep-link, capture a screenshot → previewImage + review-note. Enforces the
   * no-prod-url guard when no preview is possible. Best-effort — never throws.
   */
  prepareForReview(taskId: string, opts?: PrepareOptions): Promise<void>;
  /**
   * Same flow for a chat that works in its own worktree. The outcome (link and
   * screenshot, or why it did not start) goes to the chat as a service message.
   * Best-effort, never throws.
   */
  ensureForChat(topicId: string, opts?: ChatPreviewOptions): Promise<void>;
  /** Restarts the idle clock of the chat's preview (call at every turn end). */
  noteChatTurn(topicId: string): void;
  /** Boot (or reuse) a preview server for the task. null ⇒ couldn't. */
  ensurePreview(taskId: string): Promise<{ url: string; port: number } | null>;
  /** Kill + forget the task's preview server. Idempotent, never throws. */
  teardown(taskId: string): Promise<void>;
  /** Resolves once everything the abort of `signal` killed is dead (server tree, running prepare step). Never throws. */
  abortSettled(signal: AbortSignal): Promise<void>;
  /** Tear every preview down (shutdown). */
  teardownAll(): Promise<void>;
  /**
   * Spazzata d'AVVIO: chiude le anteprime rimaste in piedi da un server morto.
   * Torna le porte ripulite. Idempotente, non lancia mai.
   */
  sweepOrphans(): Promise<number[]>;
  /** Puts to sleep the previews nobody has opened for `idleMs` (`preview-idle.ts`). Call on a timer. */
  sweepIdle(): Promise<void>;
  /** Introspection (tests / status): the previews of TASKS. */
  list(): { taskId: string; port: number; url: string }[];
  /** The previews of chats. */
  listChats(): { topicId: string; port: number; url: string }[];
}

const DEFAULT_RANGE: [number, number] = [3400, 3450];

/**
 * How long to wait for a command's deep-link file once its server answers, ms.
 *
 * The wait ends the moment the file appears, so a generous cap costs nothing on
 * a healthy run. It used to be 15 s: on a loaded machine the seeding that
 * writes the file takes longer, the shot fell back to `/` (the app's empty
 * shell), the empty-shell gate retired it, and the visible card was parked for
 * a missing photo with its live preview up.
 */
const DEEP_LINK_WAIT_MS = 120_000;

/** The deep-link wait follows the machine load: up to 4x the base when the 1-minute load is above the core count. */
function deepLinkWaitMs(): number {
  const cores = Math.max(1, os.cpus().length);
  const factor = Math.min(4, Math.max(1, os.loadavg()[0] / cores));
  return Math.round(DEEP_LINK_WAIT_MS * factor);
}

/**
 * The pool from TOPICS_PREVIEW_PORTS ("low-high"), else the default. A Topics node that
 * shares its machine with CI runners (the permanent node, deploy/permanent-node/ci-runners.sh) moves
 * its previews below 3342, where the runners can neither bind nor connect, while the e2e
 * servers there keep 3400-3450. Anything malformed falls back to the default.
 */
export function previewPortRange(env: Record<string, string | undefined> = process.env): [number, number] {
  const m = /^(\d+)-(\d+)$/.exec((env.TOPICS_PREVIEW_PORTS ?? "").trim());
  if (!m) return DEFAULT_RANGE;
  const low = Number(m[1]), high = Number(m[2]);
  return low > 0 && high >= low && high < 65536 ? [low, high] : DEFAULT_RANGE;
}

/** A url whose host is loopback — the only kind safe to advertise for a preview. */
export function isLocalUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "0.0.0.0" || h === "::1" || h.endsWith(".localhost");
  } catch {
    return false;
  }
}

/**
 * Pagine che NON sono evidenza: il server risponde, ma quello che si vede non è
 * il lavoro del task. Il caso che ha aperto il rilievo è il 503 del bundle mai
 * costruito (worktree fresco senza `public/`), fotografato su 14 card.
 */
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /bundle not built/i,
  /cd client && bun run build/i,
  /cannot (get|find) \//i,
  /\bERR_CONNECTION_REFUSED\b/i,
  /this site can[’']t be reached/i,
];

/** True se il corpo della pagina è un placeholder/errore — niente da mostrare. */
export function isPlaceholderPage(body: string): boolean {
  const text = body.trim();
  if (!text) return true; // pagina blank: una card bianca non prova nulla
  return PLACEHOLDER_PATTERNS.some((re) => re.test(text));
}

/** Cancello sul CONTENUTO: solo una pagina servita OK e non-placeholder è evidenza. */
export function isEvidencePage(page: { status: number; body: string }): boolean {
  if (page.status >= 400) return false;
  return !isPlaceholderPage(page.body);
}

/**
 * True when the url points at the root and nothing else — `http://localhost:3402/`.
 * In this app that is the shell with no topic open: an address that names no page.
 */
export function namesNoPage(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.pathname === "/" && u.search === "" && u.hash === "";
  } catch {
    return false;
  }
}

/** Porta di un url locale, o null se non si legge. */
function portOf(raw: string): number | null {
  try {
    const u = new URL(raw);
    const p = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return Number.isFinite(p) ? p : null;
  } catch { return null; }
}

/** Default TCP-connect port probe: free ⇒ nothing is listening. */
function defaultPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: "127.0.0.1" });
    let settled = false;
    const done = (free: boolean) => { if (settled) return; settled = true; try { sock.destroy(); } catch { /* ignore */ } resolve(free); };
    sock.once("connect", () => done(false)); // something answered ⇒ taken
    sock.once("error", () => done(true));      // refused ⇒ free
    setTimeout(() => done(true), 300);
  });
}

const ANSI_ESCAPE = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*[A-Za-z]", "g");

/** Output of a child process reduced to what fits in a note: last lines, never more than ~400 characters. */
function tailOf(raw: string): string {
  const lines = raw.replace(ANSI_ESCAPE, "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const text = lines.slice(-4).join(" ⏎ ");
  return `: ${text.length > 400 ? "…" + text.slice(-400) : text}`;
}

export function createPreviewManager(deps: PreviewManagerDeps): PreviewManager {
  const live = new Map<string, LivePreview>();
  const range = deps.portRange ?? previewPortRange();
  const readyTimeoutMs = deps.readyTimeoutMs ?? 40_000;
  const readyPollMs = deps.readyPollMs ?? 500;
  const now = deps.now ?? (() => Date.now());
  const portFree = deps.portFree ?? defaultPortFree;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? (() => {});

  /**
   * Le porte PRENOTATE: scelte da `pickPort` ma non ancora in `live`.
   *
   * Fra le due cose passa tutto l'avvio — lo spawn, fino a 40 s di `waitReady`,
   * la sonda d'identità — e in quella finestra la porta non risultava «mia» a
   * nessuno. La spazzata ci cammina sopra e ammazza per cwd: un'anteprima che
   * stava nascendo veniva chiusa dalla spazzata d'avvio, che parte a T+10 s
   * proprio mentre la prima consegna sta bootando. La prenotazione chiude la
   * finestra; il `finally` di `bootPreview` la rilascia su OGNI uscita.
   */
  const reserved = new Set<number>();

  /** What an aborted `PrepareOptions.signal` set in motion: the kills and the prepare step it cut. */
  const aborts = new WeakMap<AbortSignal, Promise<unknown>[]>();
  function onAbort(signal: AbortSignal | undefined, work: () => Promise<unknown>): () => void {
    if (!signal) return () => {};
    const run = () => {
      const list = aborts.get(signal) ?? [];
      list.push(work().catch((err) => log("[preview] abort", err)));
      aborts.set(signal, list);
    };
    if (signal.aborted) { run(); return () => {}; }
    signal.addEventListener("abort", run, { once: true });
    return () => signal.removeEventListener("abort", run);
  }
  async function abortSettled(signal: AbortSignal): Promise<void> {
    // A kill can queue another one (the step that was running), so the list is drained until it stops growing.
    let seen = 0;
    for (;;) {
      const list = aborts.get(signal) ?? [];
      if (list.length === seen) return;
      const batch = list.slice(seen);
      seen = list.length;
      await Promise.all(batch);
    }
  }

  function usedPorts(): Set<number> {
    const used = new Set(Array.from(live.values()).map((p) => p.port));
    for (const p of reserved) used.add(p);
    for (const p of idle.ports()) used.add(p);
    return used;
  }

  async function pickPort(wanted: number | null = null): Promise<number | null> {
    const used = usedPorts();
    // A preview waking up goes back to the port its link points at.
    if (wanted != null && !used.has(wanted) && await portFree(wanted)) {
      reserved.add(wanted);
      return wanted;
    }
    for (let port = range[0]; port <= range[1]; port++) {
      if (used.has(port)) continue;
      if (await portFree(port)) {
        reserved.add(port);
        return port;
      }
    }
    return null;
  }

  /**
   * Attesa di prontezza CON identità minima: se il nostro figlio è morto, chi
   * risponde sulla porta non è lui. È il caso più comune del guasto — la porta
   * del pool è di un altro progetto, il figlio esce subito (EADDRINUSE) e la
   * risposta dello sconosciuto passava per «server pronto».
   */
  async function waitReady(url: string, proc: PreviewProcess, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = now() + timeoutMs;
    while (now() < deadline && !signal?.aborted) {
      if (!proc.alive()) return false;
      if (await deps.probe(url)) return proc.alive();
      await sleep(readyPollMs);
    }
    return false;
  }

  /**
   * Chi ascolta su `port`: il nostro (`own`), uno sconosciuto (`foreign`) o non
   * si sa (`unknown`, deps non iniettate / lsof muto). `unknown` non è
   * un'assoluzione: chi chiama decide quanto costa sbagliarsi.
   */
  async function ownership(port: number, expect: { pid: number | null; cwd: string | null }): Promise<"own" | "foreign" | "unknown"> {
    if (!deps.listenerPid) return "unknown";
    let pid: number | null = null;
    try { pid = await deps.listenerPid(port); } catch { return "unknown"; }
    if (pid == null) return "unknown";
    if (expect.pid != null && pid === expect.pid) return "own";
    if (!deps.processCwd || !expect.cwd) return "foreign";
    let cwd: string | null = null;
    try { cwd = await deps.processCwd(pid); } catch { return "foreign"; }
    if (!cwd) return "foreign";
    // Il listener è quasi sempre un DISCENDENTE del figlio (`bun run dev` →
    // server): non condivide il pid, ma eredita il cwd = worktree del task.
    // Il confronto è fra path CANONICI, non fra stringhe: `lsof` risponde col
    // path reale e il worktree con quello di creazione, e due nomi della stessa
    // cartella non sono un intruso.
    const [a, b] = await Promise.all([canonical(cwd), canonical(expect.cwd)]);
    return a === b ? "own" : "foreign";
  }

  /** Path senza slash finali e con i symlink risolti, quando si può. */
  async function canonical(p: string): Promise<string> {
    const trimmed = p.replace(/\/+$/, "");
    if (!deps.realPath) return trimmed;
    try { return (await deps.realPath(trimmed))?.replace(/\/+$/, "") ?? trimmed; }
    catch { return trimmed; }
  }

  /**
   * `ensurePreview` col MOTIVO del no. Il null nudo bastava finché a leggerlo
   * era solo la consegna (che sul niente tace); quando a chiedere è una persona,
   * «non è stato possibile» senza il perché non è una risposta.
   */
  function worktreeFor(sourceId: string): PreviewWorktree | null {
    if (isChatSource(sourceId)) return deps.worktreeOfTopic?.(sourceId.slice(CHAT_SOURCE_PREFIX.length)) ?? null;
    return deps.worktreeOf(sourceId);
  }

  async function bootPreview(taskId: string, signal?: AbortSignal): Promise<{ preview: { url: string; port: number } | null; reason: string | null; attempted: boolean }> {
    // `attempted` = we really tried to start something. It tells a project with
    // no interface (no command: silence is right) from one that has one and did
    // not come up (say so, with the reason).
    let attempted = false;
    const no = (reason: string) => ({ preview: null, reason, attempted });

    // Reuse a still-alive server (re-review after a reject+fix).
    const existing = live.get(taskId);
    if (existing) {
      if (existing.proc.alive()) return { preview: { url: existing.url, port: existing.port }, reason: null, attempted: true };
      live.delete(taskId); // dead — fall through and recreate
      try { deps.unregisterProcess?.(taskId); } catch { /* ignore */ }
    }

    const wt = worktreeFor(taskId);
    if (!wt) return no(isChatSource(taskId) ? "la chat non lavora in un worktree suo (nel checkout vivo l'app vera è già l'anteprima)" : "il task non ha un worktree (nessuna cartella da cui avviare un'anteprima)");
    if (wt.mode !== "branch") return no(`il worktree del task è in modalità \`${wt.mode}\`, non \`branch\`: non c'è un checkout da avviare`);

    const command = deps.resolveCommand(taskId, wt);
    if (!command || command.cmd.length === 0) return no("nessun comando di avvio riconosciuto per questo progetto (né script `dev`/`start` né override)");

    attempted = true;
    const wasOn = idle.release(taskId);
    const cancelled = "annullata: la scadenza di chi l'aveva chiesta è passata";
    if (signal?.aborted) return no(cancelled);
    const port = await pickPort(wasOn);
    if (port == null) {
      log(`[preview] no free port in ${range[0]}-${range[1]} for ${taskId}`);
      return no(`nessuna porta libera nel pool ${range[0]}-${range[1]} (troppe anteprime vive insieme)`);
    }

    // La prenotazione della porta vale finché non è in `live` (o finché non si
    // rinuncia): il `finally` è l'unico punto che la rilascia, così nessuna
    // uscita nuova può dimenticarsene.
    try {
      let proc: PreviewProcess;
      const withPort = (argv: string[]) => argv.map((a) => a.split("{port}").join(String(port)));
      const deepLinkFile = command.deepLinkFile ? command.deepLinkFile.split("{port}").join(String(port)) : null;
      const childEnv = {
        PORT: String(port), HOST: "127.0.0.1", BROWSER: "none",
        ...(deepLinkFile ? { PREVIEW_DEEP_LINK_FILE: deepLinkFile } : {}),
        ...(command.env ?? {}),
      };
      const argv = withPort(command.cmd);
      try {
        deps.ensureMediaDir();
        // Preparation steps first: dependencies and builds do NOT belong inside
        // the readiness wait, which is made for a server that is coming up.
        if (deps.runStep) {
          for (const step of command.prepare ?? []) {
            const stepArgv = withPort(step);
            const stepRun = deps.runStep(stepArgv, { cwd: wt.absPath, env: childEnv, timeoutMs: command.prepareTimeoutMs ?? 300_000, signal });
            // The step's child is killed by `runStep` through the signal: the abort waits for it to be gone.
            const forget = onAbort(signal, () => stepRun);
            const res = await stepRun.finally(forget);
            if (signal?.aborted) return no(cancelled);
            if (!res.ok) {
              log(`[preview] prepare step failed for ${taskId}: ${stepArgv.join(" ")}`);
              return no(`il passo \`${stepArgv.join(" ")}\` non è riuscito${tailOf(res.tail)}`);
            }
          }
        }
        if (signal?.aborted) return no(cancelled);
        proc = deps.spawn(argv, { cwd: wt.absPath, env: childEnv });
      } catch (err) {
        log(`[preview] spawn failed for ${taskId}`, err);
        return no(`avvio fallito: \`${argv.join(" ")}\` non è partito`);
      }

      // From here the process exists, registered or not: an abort kills THIS one,
      // through `live` only while `live` still holds it, so it never reaches a newer server of the card.
      const spawned = proc;
      onAbort(signal, async () => {
        if (live.get(taskId)?.proc === spawned) await teardown(taskId);
        else await spegniAlbero(spawned, taskId);
      });

      const probeUrl = `http://127.0.0.1:${port}/`;
      const waitMs = command.readyTimeoutMs ?? readyTimeoutMs;
      const ready = await waitReady(probeUrl, proc, waitMs, signal);
      if (signal?.aborted) return no(cancelled);
      if (!ready) {
        const exited = !proc.alive();
        const tail = proc.tail?.() ?? "";
        log(`[preview] server for ${taskId} never became ready on :${port} — killing`);
        await spegniAlbero(proc, taskId);
        return no(
          exited
            ? `\`${argv.join(" ")}\` è uscito prima di rispondere su :${port}${tailOf(tail)}`
            : `\`${argv.join(" ")}\` non ha risposto su :${port} entro ${Math.round(waitMs / 1000)}s${tailOf(tail)}`,
        );
      }

      // Risponde: ma è LUI? Un dev server estraneo già in ascolto sulla porta del
      // pool verrebbe adottato in silenzio come anteprima del task.
      const owns = await ownership(port, { pid: proc.pid, cwd: wt.absPath });
      if (owns === "foreign") {
        log(`[preview] :${port} answers but belongs to another process — refusing to adopt it for ${taskId}`);
        await spegniAlbero(proc, taskId);
        return no(`su :${port} risponde un processo che non è di questo worktree, e non lo adotto come anteprima`);
      }
      if (owns === "unknown") log(`[preview] owner of :${port} unverified for ${taskId} (child alive — accepting)`);

      const fallbackPath = command.deepLinkPath && command.deepLinkPath.startsWith("/") ? command.deepLinkPath : "/";
      let deepLink = fallbackPath;
      let announced = false;
      let noRelevantPage = false;
      const promised = Boolean(deepLinkFile && deps.readDeepLink);
      const deepLinkWait = deepLinkWaitMs();
      if (deepLinkFile && deps.readDeepLink) {
        // The command writes the file once its data is seeded, so waiting for it
        // is the real "ready to be photographed": the server answering only says
        // the port is open.
        const until = now() + deepLinkWait;
        for (;;) {
          let found: string | null = null;
          try { found = deps.readDeepLink(deepLinkFile); } catch { found = null; }
          if (found === NO_RELEVANT_PAGE) { noRelevantPage = true; break; }
          if (found && found.startsWith("/")) { deepLink = found; announced = true; break; }
          if (!proc.alive() || now() >= until || signal?.aborted) break;
          await sleep(readyPollMs);
        }
      }
      if (signal?.aborted) return no(cancelled);
      // The command looked at the diff and found no view worth a photo: a generic page would be the same picture on every card.
      if (noRelevantPage) {
        await spegniAlbero(proc, taskId);
        return no("nessuna foto pertinente: i file toccati dal diff non indicano una vista dell'app da aprire (barra laterale, tab, board, chat)");
      }
      // Which page we are about to call the preview, and who chose it: the only
      // line that makes the next blank photo readable in the log.
      log(`[preview] deep link for ${taskId} on :${port}: ${deepLink} (${announced ? "announced by the command" : promised ? "fallback, never announced" : "declared by the project"})`);

      // A COMMAND THAT PROMISED A PAGE AND NEVER NAMED ONE HAS NOTHING TO SHOW.
      //
      // The bare `/` of this app is the shell with no topic open. Photographing
      // it produced exactly the delivery that opened this card: a shot the
      // empty-shell gate retires, on a card whose live preview was up, over four
      // attempts — because the url was cached in `live` and every later attempt
      // reused the same page. So the boot FAILS here, with the reason, and the
      // next attempt starts a fresh server that seeds again.
      if (promised && !announced && fallbackPath === "/") {
        log(`[preview] no page announced for ${taskId} on :${port} — refusing to photograph the bare home`);
        await spegniAlbero(proc, taskId);
        return no(
          `l'anteprima è partita su :${port} ma non ha mai annunciato la pagina da fotografare entro ${Math.round(deepLinkWait / 1000)}s ` +
          "(i dati di esempio non sono stati creati): fotografare la `/` nuda darebbe l'app senza nessun topic aperto, cioè un'evidenza falsa",
        );
      }
      // Aborted while booting: the listener already killed the process, and it must never land in `live`.
      if (signal?.aborted) return no(cancelled);
      const url = `http://localhost:${port}${deepLink}`;
      live.set(taskId, { taskId, port, url, proc, worktreePath: wt.absPath, startedAt: now() });
      try {
        deps.registerProcess?.({ taskId, port, pid: proc.pid, command: command.cmd.join(" "), cwd: wt.absPath });
      } catch { /* panel registration is best-effort */ }
      return { preview: { url, port }, reason: null, attempted: true };
    } finally {
      reserved.delete(port);
    }
  }

  async function ensurePreview(taskId: string): Promise<{ url: string; port: number } | null> {
    return (await bootPreview(taskId)).preview;
  }

  /** True when this task's project announces the page to photograph (deep-link file). */
  function announcesItsPage(taskId: string): boolean {
    if (!deps.readDeepLink) return false;
    const wt = deps.worktreeOf(taskId);
    if (!wt || wt.mode !== "branch") return false;
    try { return Boolean(deps.resolveCommand(taskId, wt)?.deepLinkFile); } catch { return false; }
  }

  /** L'url che risponde è davvero dell'anteprima di QUESTO task? */
  async function reusable(taskId: string, url: string): Promise<boolean> {
    const mine = live.get(taskId);
    if (mine && mine.url === url && mine.proc.alive()) return true;
    const port = portOf(url);
    if (port == null) return false;
    const cwd = worktreeFor(taskId)?.absPath ?? null;
    const owns = await ownership(port, { pid: mine?.proc.pid ?? null, cwd });
    if (owns !== "own") {
      log(`[preview] refusing to reuse ${url} for ${taskId}: listener is ${owns} (not this task's preview)`);
      return false;
    }
    return true;
  }

  async function prepareForReview(taskId: string, opts?: PrepareOptions): Promise<void> {
    const explain = opts?.explain === true;
    try {
      const existing = deps.currentPreviewImage?.(taskId);
      const keepsOwnEvidence = holdsOwnEvidence(existing, explain, deps.previewEvidenceExists);
      // D20 is a DIFFERENT question than the card's thumbnail, and it must be
      // asked even when the thumbnail question is already settled (own
      // evidence kept) or answers badly (placeholder, blank shot, empty app
      // shell): those three cases used to skip `writeVisualProof` entirely, so
      // a `.tsx` behind an agent's own evidence, or behind a worktree that
      // never served a useful page, never got proven. `needsProof` decides
      // ONCE whether it is worth resolving a `url` at all for a card that has
      // nothing to prove — the common case, where nothing below changes.
      const wt = deps.worktreeOf(taskId);
      const needsProof = Boolean(wt && deps.needsVisualProof?.(taskId, wt));
      async function tryWriteProof(url: string | null, unavailableReason: string | null): Promise<void> {
        if (!wt || !needsProof || !deps.writeVisualProof || opts?.signal?.aborted) return;
        try {
          const outcome = await deps.writeVisualProof({ taskId, wt, url, unavailableReason: unavailableReason ?? undefined });
          if (outcome && "failure" in outcome) {
            deps.addReviewNote(taskId, {
              kind: "service",
              replaces: VISUAL_PROOF_NOTE_SLOT,
              content: `${VISUAL_PROOF_NOTE_PREFIX} non scritta. ${outcome.failure}.`,
            });
          }
        } catch (err) {
          log(`[preview] writeVisualProof failed for ${taskId}`, err);
        }
      }
      if (keepsOwnEvidence && !needsProof) { log(`[preview] preserving durable evidence for ${taskId}; live capture not needed`); return; }
      const cur = deps.currentOutputUrl(taskId);

      // If the agent already left a LIVE local server (its own run_script dev
      // server), reuse it instead of double-booting — and don't override its
      // deep-link. Only fall through to our own preview when there's nothing
      // reachable to point at.
      //
      // «Risponde» NON basta più: un output_url vecchio resta puntato su una
      // porta che nel frattempo può essere di chiunque. Si riusa solo se è la
      // NOSTRA anteprima viva, o se chi ascolta su quella porta ha per cwd il
      // worktree del task. Non verificabile ⇒ non si riusa: costa un boot, non
      // una consegna con l'evidenza di un altro progetto.
      let url: string | null = null;
      let refusedLocal = false;
      let bootFailure: string | null = null;
      let bootAttempted = false;
      if (cur && isLocalUrl(cur) && (await deps.probe(cur))) {
        if (announcesItsPage(taskId) && namesNoPage(cur)) {
          // A SAVED URL THAT NAMES NO PAGE IS THE SCAR OF THE OLD BUG.
          //
          // `output_url` outlives the server, so the bare `/` written by a boot
          // whose seed never spoke came back on every later attempt and got the
          // same shot retired, for ever. The project announces its page: an
          // address without one is not reused, it is replaced by a fresh boot.
          log(`[preview] ${cur} for ${taskId} names no page — not reusing it, booting a fresh preview`);
        } else if (await reusable(taskId, cur)) url = cur;
        else refusedLocal = true;
      }
      // Chi ha scelto questo indirizzo? Cambia il PESO di ciò che si dice dopo:
      // un url messo da una persona che smette di rispondere è una notizia; una
      // porta che abbiamo aperto noi in un worktree senza bundle è la normalità.
      let nostro = false;
      if (!url) {
        const res = await bootPreview(taskId, opts?.signal);
        if (opts?.signal?.aborted) return;
        if (res.preview) { url = res.preview.url; nostro = true; deps.setOutputUrl(taskId, url); }
        else { bootFailure = res.reason; bootAttempted = res.attempted; }
      }

      if (!url) {
        // No preview possible. Never leave a prod URL standing for undeployed
        // code — né un url locale di cui abbiamo appena stabilito che chi
        // risponde NON è questo task (è così che nasce l'evidenza di un altro
        // progetto: la porta risponde, quindi «c'è l'anteprima»).
        if (cur && !isLocalUrl(cur)) {
          deps.setOutputUrl(taskId, null);
          deps.addReviewNote(taskId, {
            content: `⚠️ output_url rimosso: puntava a ${cur}, ma il codice di questo task non è deployato lì. Nessuna anteprima viva disponibile per questo worktree.`,
          });
        } else if (refusedLocal) {
          deps.setOutputUrl(taskId, null);
          deps.addReviewNote(taskId, {
            content: `⚠️ output_url rimosso: su ${cur} risponde un processo che non è l'anteprima di questo task. Nessuna anteprima viva disponibile per questo worktree.`,
          });
        } else if (explain) {
          // Nessun url da ritirare, quindi alla consegna qui non si direbbe
          // nulla. Ma la richiesta è di una persona: il no va motivato.
          deps.addReviewNote(taskId, {
            content: `⚠️ Ricattura evidenza: nessuna anteprima possibile. Motivo: ${bootFailure ?? "il progetto non è avviabile da questo worktree"}. Allega tu l'anteprima, oppure rimanda il task all'agente.`,
          });
        } else if (bootAttempted && bootFailure) {
          // The project HAS a start command and it did not come up: the reason is
          // written, otherwise the card stays blind and nobody knows why
          // (measured: 235 boots never ready in the logs and almost no note).
          // `service`, not `review-note`: it is a condition of the worktree, not
          // a finding about this work. With no start command (`attempted` false)
          // we stay quiet, as before.
          deps.addReviewNote(taskId, {
            kind: "service",
            replaces: PREVIEW_NOTE_SLOT,
            content: `${PREVIEW_NOTE_PREFIX} non avviata. ${bootFailure}.`,
          });
        }
        await tryWriteProof(null, bootFailure ?? "nessuna anteprima disponibile per questo worktree");
        return;
      }

      // Cancello sul CONTENUTO: si guarda la pagina PRIMA di fotografarla. Un
      // placeholder o un errore non è evidenza — e un'evidenza falsa è peggio
      // di nessuna evidenza, quindi qui si AZZERA anche l'anteprima vecchia.
      const page = deps.fetchPage ? await deps.fetchPage(url).catch(() => null) : null;
      if (page && !isEvidencePage(page)) {
        const why = page.status >= 400
          ? `ha risposto ${page.status}`
          : "mostra una pagina di placeholder (nessun contenuto del task)";
        // Il ritiro va sulla CARD (motivo compreso), non solo nel thread: una
        // nota resterebbe a dire «non c'è anteprima» anche dopo che ne è
        // arrivata una nuova.
        try {
          if (deps.retirePreview) deps.retirePreview(taskId, `l'anteprima viva ${why}`);
          else deps.setPreviewImage(taskId, "");
        } catch (err) { log(`[preview] clearPreviewImage failed for ${taskId}`, err); }
        // IL PESO DELLA FRASE SEGUE CHI HA APERTO LA PORTA.
        //
        // Quando l'indirizzo è nostro — l'abbiamo appena avviato noi nel
        // worktree — un 503 non è una scoperta: è un worktree senza bundle
        // costruito, cioè la condizione normale di quasi ogni card. Scritta come
        // `review-note` diventava l'ULTIMA riga del thread di OGNI consegna,
        // sopra il riassunto dell'agente: misurato il 19/08 su sette card in
        // review su sette, tutte con lo stesso avviso in coda. Una nota che
        // compare sempre non informa nessuno, e occupa il posto in cui l'umano
        // cerca «cos'è stato fatto».
        //
        // Se invece l'indirizzo l'aveva messo una persona (`output_url`) e
        // adesso non risponde, quella è una notizia e resta in evidenza.
        deps.addReviewNote(taskId, {
          kind: nostro ? "service" : "review-note",
          replaces: PREVIEW_NOTE_SLOT,
          content: nostro
            ? `${PREVIEW_NOTE_PREFIX} non allegata. ${url} ${why}. Il worktree probabilmente non ha un bundle costruito (\`cd client && bun run build\`).`
            : `${PREVIEW_NOTE_PREFIX} ⚠️ nessuna evidenza allegata. ${url} ${why}. ` +
              "Un'evidenza falsa è peggio di nessuna evidenza. Se il worktree serve un bundle, costruiscilo (`cd client && bun run build`) e allega tu l'anteprima.",
        });
        await tryWriteProof(null, `l'anteprima viva ${why}`);
        return;
      }

      // D20 wants its own shot even when the thumbnail question is already
      // settled by the card's own evidence: run the proof capture off the
      // real `url`, then stop before touching the thumbnail at all.
      if (keepsOwnEvidence) {
        await tryWriteProof(url, null);
        log(`[preview] preserving durable evidence for ${taskId}; proof captured separately`);
        deps.addReviewNote(taskId, {
          content: `${PREVIEW_NOTE_PREFIX} viva su ${url}, ma la card ha già un'evidenza propria: non la sostituisco.`,
          replaces: PREVIEW_NOTE_SLOT,
        });
        return;
      }

      // Evidence: screenshot at 1440px → previewImage (card thumb) + review-note.
      const outPath = join(deps.mediaDir, `${taskId.slice(0, 8)}.png`);
      let shot = false;
      try {
        deps.ensureMediaDir();
        shot = await deps.screenshot(url, outPath, { width: 1440 });
      } catch (err) { log(`[preview] screenshot failed for ${taskId}`, err); }

      // A SUCCESSFUL SHOT IS NOT EVIDENCE. The content gate reads the HTML the
      // server sends, but this app is a SPA: what the server sends is the
      // shell, what the camera captures is what React drew afterwards. Between
      // the two there is room for a blank page, and there was one: 4257 bytes
      // over 1280x720, attached to a card in review as its delivery. Here we
      // look at the image itself.
      const blank = shot && deps.blankShot ? deps.blankShot(outPath) : false;
      if (blank) {
        log(`[preview] screenshot vuoto per ${taskId}: non lo allego`);
        // RETIRE, do not blank. This branch said "retired" in the thread and
        // then called `setPreviewImage(taskId, "")`, which by contract turns NO
        // state on: the card was left with no reason written and, on restart,
        // took the same shot back from the thread. The branch above
        // (placeholder/error) has always retired for real: two branches, one
        // sentence, two behaviours.
        try {
          if (deps.retirePreview) deps.retirePreview(taskId, "lo scatto e' una pagina bianca, non il lavoro della card");
          else deps.setPreviewImage(taskId, "");
        } catch (err) { log(`[preview] retirePreview (pagina bianca) failed for ${taskId}`, err); }
        deps.addReviewNote(taskId, {
          kind: "service",
          replaces: PREVIEW_NOTE_SLOT,
          content: `${PREVIEW_NOTE_PREFIX} ritirata. ${url} ha risposto e la foto e' venuta, ma e' una pagina bianca: un'evidenza falsa e' peggio di nessuna evidenza.`,
        });
        await tryWriteProof(null, "lo scatto e' una pagina bianca, non il lavoro della card");
        return;
      }

      // The shot is dense (passes `blankShot`) but might still be showing
      // nothing about THIS card: the app's own "no topic selected" welcome
      // screen. Only worth asking when we already have a shot to throw away.
      const emptyShell = shot && !blank && deps.emptyAppShell ? await deps.emptyAppShell(url).catch(() => false) : false;
      if (emptyShell) {
        log(`[preview] app vuota (nessun topic) per ${taskId}: non la allego`);
        try {
          if (deps.retirePreview) deps.retirePreview(taskId, "lo scatto mostra l'app vuota (nessun topic aperto), non il lavoro della card");
          else deps.setPreviewImage(taskId, "");
        } catch (err) { log(`[preview] retirePreview (app vuota) failed for ${taskId}`, err); }
        deps.addReviewNote(taskId, {
          kind: "service",
          replaces: PREVIEW_NOTE_SLOT,
          content: `${PREVIEW_NOTE_PREFIX} ritirata. ${url} ha risposto e la foto e' venuta, ma mostra la schermata vuota dell'app: un'evidenza falsa e' peggio di nessuna evidenza.`,
        });
        await tryWriteProof(null, "lo scatto mostra l'app vuota (nessun topic aperto), non il lavoro della card");
        return;
      }

      if (shot) {
        // `keepsOwnEvidence` already handled above and returned: by the time we
        // get here there is no own evidence left to protect, so the capture
        // always becomes the card's evidence.
        await tryWriteProof(url, null);
        try { deps.setPreviewImage(taskId, outPath); } catch (err) { log(`[preview] setPreviewImage failed for ${taskId}`, err); }
        deps.addReviewNote(taskId, {
          content: `${PREVIEW_NOTE_PREFIX} viva e pronta su ${url}`,
          media: [outPath],
          replaces: PREVIEW_NOTE_SLOT,
        });
      } else {
        const why = deps.screenshotFailure?.() ?? null;
        deps.addReviewNote(taskId, {
          content: `${PREVIEW_NOTE_PREFIX} viva su ${url}, screenshot non catturato${why ? `. Motivo: ${why}` : ""}.`,
          replaces: PREVIEW_NOTE_SLOT,
        });
      }
    } catch (err) {
      log(`[preview] prepareForReview failed for ${taskId}`, err);
    }
  }

  /**
   * SPEGNE L'ALBERO, non l'handle.
   *
   * `proc.kill()` uccide il WRAPPER (`bun run dev`, `npm run dev`), non il dev
   * server che ha generato: quello viene reparentato a init e resta vivo con la
   * porta presa e la CPU accesa. E' esattamente cio' che il commento di
   * `teardown` spiega qui sotto, e le due uscite di errore di `bootPreview` lo
   * facevano lo stesso — cioe' proprio dove il server e' mezzo avviato e
   * nessuno lo sta piu' guardando. Il pool 3400-3450 si consuma cosi', finche'
   * una card in review non ha piu' dove nascere («nessuna porta libera»), che e'
   * il messaggio d'errore che il codice stesso prevede.
   */
  async function spegniAlbero(proc: PreviewProcess, taskId: string): Promise<void> {
    if (proc.pid && deps.killTree) {
      try { await deps.killTree(proc.pid); } catch (err) { log(`[preview] killTree failed for ${taskId}`, err); }
    }
    try { proc.kill(); } catch { /* ignore */ }
  }

  async function teardown(taskId: string): Promise<void> {
    idle.release(taskId);
    const p = live.get(taskId);
    if (!p) return;
    live.delete(taskId);
    chats.clearIdle(taskId);
    // L'ALBERO, non il wrapper, e PRIMA di lui. `deps.spawn` lancia
    // `bun run dev`: il processo che ASCOLTA e' un suo discendente, e segnalare
    // solo il padre lo lasciava vivo con la porta occupata per sempre.
    // L'ordine e' misurato, non estetico: uccidere prima il wrapper spezza
    // l'albero — il figlio viene reparentato a init e da quel momento nessuna
    // discendenza lo ritrova. Quindi si chiude l'albero (che comprende il
    // wrapper) e solo dopo si chiude l'handle, per i casi in cui la
    // discendenza non si e' potuta leggere.
    const pid = p.proc.pid;
    if (pid && deps.killTree) {
      try { await deps.killTree(pid); } catch (err) { log(`[preview] killTree failed for ${taskId}`, err); }
    }
    try { p.proc.kill(); } catch (err) { log(`[preview] kill failed for ${taskId}`, err); }
    try { deps.unregisterProcess?.(taskId); } catch { /* ignore */ }
  }

  async function teardownAll(): Promise<void> {
    for (const taskId of [...live.keys(), ...idle.sleeping()]) await teardown(taskId);
  }

  /**
   * Le anteprime che nessuno ha mai ritirato.
   *
   * Il registro delle anteprime vive e' in MEMORIA: se il server muore (o
   * ricarica) mentre una e' su, il suo albero resta in piedi e la porta del pool
   * resta occupata per sempre — e con un pool di 51 porte bastano poche morti
   * per lasciare una card in review senza evidenza. Nessun altro le raccoglie:
   * il rilevatore del pannello attribuisce per ALBERO di una PTY claude, e
   * un'anteprima non e' figlia di nessuna PTY.
   *
   * Il riconoscimento e' lo stesso del cancello d'identita': chi ascolta su una
   * porta del pool con per cwd un worktree conosciuto e' una nostra anteprima.
   * Un dev server di un'altra cartella non viene toccato, mai — un falso
   * positivo qui ammazzerebbe il lavoro di una persona.
   */
  async function sweepOrphans(): Promise<number[]> {
    if (!deps.listenerPid || !deps.processCwd || !deps.knownWorktreePaths || !deps.killTree) return [];
    let roots: string[];
    try { roots = deps.knownWorktreePaths(); } catch { return []; }
    if (!roots.length) return [];
    const known = new Set(await Promise.all(roots.map(canonical)));
    // I pid rivendicati dal pannello Processi si leggono UNA volta, prima del
    // giro: un dev server acceso da un agente nel suo worktree è
    // indistinguibile da un residuo se si guarda solo il cwd.
    let protectedPids = new Set<number>();
    if (deps.protectedPids) {
      try { protectedPids = await deps.protectedPids(); } catch { protectedPids = new Set(); }
    }
    const cleared: number[] = [];
    for (let port = range[0]; port <= range[1]; port++) {
      // `usedPorts()` SI RILEGGE A OGNI PORTA, e non è pignoleria: il giro fa un
      // `lsof` per porta su 51 porte, e un'anteprima che nasce nel frattempo non
      // esisteva nello snapshot preso all'inizio. Con la prenotazione a
      // `pickPort`, la sua porta è già «mia» prima ancora dello spawn.
      if (usedPorts().has(port)) continue; // e' un'anteprima VIVA (o in avvio) di questo processo
      let pid: number | null = null;
      try { pid = await deps.listenerPid(port); } catch { continue; }
      if (pid == null || pid <= 0) continue;
      if (protectedPids.has(pid)) {
        log(`[preview] sweep: :${port} tenuta da ${pid}, che il pannello Processi rivendica — non la tocco`);
        continue;
      }
      let cwd: string | null = null;
      try { cwd = await deps.processCwd(pid); } catch { continue; }
      if (!cwd) continue;
      if (!known.has(await canonical(cwd))) continue;
      log(`[preview] sweep: :${port} tenuta da ${pid} in un worktree senza anteprima viva — la chiudo`);
      try { await deps.killTree(pid); cleared.push(port); }
      catch (err) { log(`[preview] sweep: killTree failed on :${port}`, err); }
    }
    return cleared;
  }

  // Waking can change the deep link (a fresh preview seeds fresh data): a card pointing at this port follows it.
  const wake = async (id: string): Promise<void> => {
    const { preview } = await bootPreview(id);
    if (preview && !isChatSource(id) && deps.currentOutputUrl(id)?.includes(`:${preview.port}`)) deps.setOutputUrl(id, preview.url);
  };
  const idle = createPreviewIdle({ deps, live, log, teardown, wake });
  const chats = createChatPreviews({
    deps, live, log, teardown, sleep: (id) => idle.sleep(id), bootPreview, worktreeFor, isEvidencePage, notePrefix: PREVIEW_NOTE_PREFIX,
  });

  function listPreviews() {
    return Array.from(live.values()).filter((p) => !isChatSource(p.taskId)).map((p) => ({ taskId: p.taskId, port: p.port, url: p.url }));
  }

  return { prepareForReview, ensureForChat: chats.ensureForChat, noteChatTurn: chats.noteChatTurn, ensurePreview, teardown, abortSettled, teardownAll, sweepOrphans, sweepIdle: idle.sweep, list: listPreviews, listChats: chats.listChats };
}
