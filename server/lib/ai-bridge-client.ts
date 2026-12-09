// AI Bridge client — the ONE server-side socket to the detached ai-bridge
// daemon (server/ai-bridge.mjs). Modeled on the terminal PTY-bridge client
// (server/routes/terminal.ts): a singleton connection, spawn-the-daemon-if-
// absent, reconnect-on-close, ping/pong watchdog. The daemon owns the `claude`
// children, so this client can disconnect (server restart) and a fresh client
// reconnects and re-attaches to the still-running turns.
//
// Purpose-built API (spawn/attach/write/signal/kill + per-session frame
// routing) rather than a literal port — the AI protocol is stream-json over
// offset-addressed `data` frames, not terminal bytes.
import net from "node:net";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { augmentPath } from "../utils/path-env";
import { envDataDir, resolveStateDir } from "./data-dir";
import { registerFleetSocket } from "./fleet-usage";
import { aiBridgeDaemonLaunch } from "./ai-bridge-daemon-argv";
import { withoutGatewayToken } from "./child-env";
import { BridgeAckStalled, BridgeConnectionLost, isRetryableBridgeError, shouldRecycleSocket } from "./ai-bridge-errors";
export { shouldRecycleSocket } from "./ai-bridge-errors";
// runtime-dep-ok: a static import, not a spawn. The compiled server bundles this
// module like any other, so there is no loose .mjs to miss and no runtime to run it.
import { bridgeOutsideGuiSession, guiSessionName } from "../pty-bridge-platform.mjs";

import type { AttachResult, SessionHandlers, SessionInfo, SpawnOpts } from "./ai-bridge-types";
export type { AttachResult, SessionHandlers, SessionInfo, SpawnOpts } from "./ai-bridge-types";

/**
 * How long an ack is awaited, per request type.
 *
 * It was 5 seconds for all, and that figure was wrong twice over. A `list` is a
 * round trip inside the daemon: if it does not answer in 5s it is broken.
 * A `spawn` has to fork a `claude` process — under load (ten live panes,
 * a `bun test` running) 5 seconds get exceeded with nothing broken, and
 * the turn died with «ack timeout» on screen. Now every request has its
 * own time, and — what matters more — a dropped socket no longer waits out the
 * timeout: it fails fast and is retried (see `request`).
 */
// Env overrides for tests — production never sets these.
// TOPICS_AI_BRIDGE_ACK_MS, TOPICS_AI_BRIDGE_WATCHDOG_MS, TOPICS_AI_BRIDGE_PONG_MS,
// TOPICS_AI_BRIDGE_STALL_TICK_MS let a test shrink the wait windows without
// sitting through the real production timers.
const ACK_TIMEOUT_MS = Number(process.env.TOPICS_AI_BRIDGE_ACK_MS) || 5_000;
const SPAWN_ACK_TIMEOUT_MS = Number(process.env.TOPICS_AI_BRIDGE_SPAWN_ACK_MS) || 20_000;
const ATTACH_ACK_TIMEOUT_MS = Number(process.env.TOPICS_AI_BRIDGE_ATTACH_ACK_MS) || 15_000;
const WATCHDOG_EVERY_MS = Number(process.env.TOPICS_AI_BRIDGE_WATCHDOG_MS) || 15_000;
const PONG_TIMEOUT_MS = Number(process.env.TOPICS_AI_BRIDGE_PONG_MS) || 45_000;

/**
 * I tempi qui sopra sono deadline sul SILENZIO, non sul totale.
 *
 * Misurato (`scripts/ai-bridge-replay-bench.ts`): sei sessioni con store da
 * 7 MB che riattaccano insieme mettono in coda ~44 MB su UN socket, e le
 * risposte escono a scaletta — 0,2s, 2,0s, 3,4s, 4,4s, 4,9s, 5,2s. Il daemon
 * risponde a un ping in 4 ms per tutto il tempo (sonda fuori processo) e
 * l'event loop del server non si ferma mai oltre i 7 ms: nessuno dei due è
 * bloccato. Ciò che scade è l'attesa di chi sta DIETRO ai megabyte degli
 * altri sullo stesso tubo. Un `list` da 5s scade così, e a venti sessioni ci
 * finisce anche il `pong` — con l'effetto peggiore di tutti, perché il
 * watchdog lo legge come «daemon morto», ricicla il socket, e il riciclo
 * stacca ogni attacco → `onReconnect` riattacca tutto → altri megabyte in
 * coda. È il moltiplicatore che in produzione ha prodotto 51 timeout di fila.
 *
 * Quindi: finché ARRIVANO BYTE dal daemon, il ponte non è morto — è occupato.
 * Un tetto assoluto resta, perché «occupato per sempre» va comunque chiuso.
 */
const MAX_ACK_WAIT_MS = Number(process.env.TOPICS_AI_BRIDGE_MAX_ACK_MS) || 90_000;
/** Extra wait for a spawn's late ack after the absolute cap, while the daemon is busy but alive. */
const SPAWN_LATE_ACK_MS = Number(process.env.TOPICS_AI_BRIDGE_SPAWN_LATE_MS) || 120_000;
/** Ogni quanto il waiter si sveglia per chiedersi se il ponte è ancora muto. */
const STALL_TICK_MS = Number(process.env.TOPICS_AI_BRIDGE_STALL_TICK_MS) || 1_000;
/**
 * Un timer che scatta MOLTO più tardi del dovuto non racconta il ponte:
 * racconta noi, fermi (un fold lungo, una GC, la macchina sotto carico). Quel
 * ritardo non va addebitato al daemon, o basterebbe un blocco nostro per
 * dichiarare perso un ack che stava per arrivare.
 */
const LOOP_STALL_FORGIVENESS_MS = 2_000;
/** Tentativi totali per una richiesta (il primo più i ritentativi). */
const REQUEST_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 250;

/**
 * How many daemons may be spawned, and in what window, before we declare a
 * failure instead of spawning more. See the use site in `ensureConnected`:
 * without a cap that branch is a fork bomb.
 *
 * The budget is PER SOCKET, not per process. The brawl that sank the machine on
 * 2026-08-13 was between daemons fighting over one socket, and a global cap
 * would punish a second client talking to a completely different socket (other
 * cwd, so other hash) just for living in the same process. It is also what
 * keeps the cap invisible to tests, which open many isolated bridges in a row.
 */
const SPAWN_WINDOW_MS = 60_000;
const SPAWN_MAX = 3;
const recentSpawns = new Map<string, number[]>();

/** The daemon's answer to an `attach`. */
type AttachedFrame = { type: "attached"; id: string; endOffset: number; alive: boolean; exitCode?: number | null; missing?: boolean; lastDataAt?: unknown; protocol?: unknown };
function attachResult(m: AttachedFrame): AttachResult {
  return {
    endOffset: m.endOffset, alive: m.alive, exitCode: m.exitCode ?? null, missing: m.missing === true,
    ...(typeof m.lastDataAt === "number" ? { lastDataAt: m.lastDataAt } : {}),
    protocol: typeof m.protocol === "number" ? m.protocol : 1,
  };
}

type Waiter = {
  /** The request id this waiter's frame went out with (protocol 4 echoes it). */
  rid: number;
  pred: (m: any) => boolean;
  resolve: (m: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Da quando questo waiter considera il ponte muto. Riparte a ogni byte che
   *  arriva dal daemon, e ogni volta che il ritardo del timer dimostra che a
   *  essere fermi eravamo noi. */
  silentSince: number;
};

export class AiBridgeClient {
  private socket: net.Socket | null = null;
  private ready = false;
  private connecting = false;
  private readyResolvers: Array<() => void> = [];
  private readonly handlers = new Map<string, SessionHandlers>();
  /**
   * Spawns sent and not yet acknowledged, by session id. An `exit` frame names
   * only the id, and until the daemon acks the new spawn the one child it can
   * be about is the PREVIOUS incarnation: the daemon writes `spawned` in the
   * same tick it starts the child, so a new child's exit always follows its ack
   * on the socket. Measured 24/09 (3 runs out of 8): Stop, send, then /clear
   * within half a second. The killed child died before the daemon read the
   * spawn, so its exit went out with no successor to hide it, and this client
   * handed it to the NEW turn's handlers: "Process exited with code null" on a
   * message that had not even started.
   */
  private readonly spawnsInFlight = new Map<string, { rid: number }>();
  private readonly waiters: Waiter[] = [];
  /** The replies whose waiter hit the cap, by rid (`BridgeAckStalled.late`). */
  private readonly lateReplies = new Map<number, (reply: unknown) => void>();
  /**
   * Ids killed and not respawned yet. Until the ack of the next spawn, every frame for such an id is the old
   * incarnation's: the daemon answers a socket's lines in order and stops streaming a child it kills, so what
   * comes before that ack is an attach's replay answered before the kill, or output printed before it. Frames
   * carry only the id: delivered, the successor would fold them. Needs no rid: the window closes at the `spawned`.
   */
  private readonly killed = new Set<string>();
  /** The daemon echoes rids (protocol 4): without them a late reply cannot be told from any other. */
  private ridEcho = false;
  /** Last request id handed out: every frame that can be answered gets a fresh one. */
  private ridSeq = 0;
  private readonly reconnectCbs = new Set<() => void>();
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  /** Ultimo byte ricevuto dal daemon, di chiunque fosse. Vedi `setupReader`. */
  private lastByteAt = 0;
  private disposed = false;
  private connectedDaemonPid: number | null = null;
  private reconnectOwed = false; // a socket was lost, the re-attach callbacks not run since: the next connection settles it

  /**
   * The pid of the daemon on the other end, as its pong says; null until it
   * answers, or when it predates the field. Another KNOWN pid means the daemon
   * that held a child is gone, and the child with it: a session the new daemon
   * does not know was lost with its daemon, not by its own child (25/09 12:57,
   * four live CLIs killed by an orphaned daemon shutting itself down). A null
   * says nothing either way (`resyncStream` in providers/claude-code.ts). Not a
   * count of spawns: a spawn that finds the old daemon still answering exits,
   * and this client reconnects to the same one.
   */
  get daemonPid(): number | null {
    return this.connectedDaemonPid;
  }

  readonly socketPath: string;
  readonly storeDir: string;

  constructor() {
    this.socketPath = computeSocketPath();
    this.storeDir = join(resolveStateDir(process.cwd()), "ai-bridge");
    // Detached daemon: it outlives this server and is reparented to launchd, so
    // only its command line ties it back to us. Declaring the socket is what puts
    // it (and its children) into the RAM/CPU figure the status bar shows.
    registerFleetSocket("ai-bridge", this.socketPath);
  }

  // --- connection ---

  async ensureConnected(): Promise<void> {
    // Un client CHIUSO non riapre niente. La guardia stava solo dentro
    // l'handler `close` — cioè al momento della chiusura, non al momento
    // dell'uso — e da quando `request` riprova su un guasto di connessione
    // quella distinzione conta: un `dispose()` mentre una richiesta è in volo
    // le faceva catturare `BridgeConnectionLost`, riconnettere, e — se il
    // socket del daemon era già sparito — SPAWNARE UN DAEMON NUOVO, detached,
    // vivo per mezz'ora e su un socket a cui nessuno si riconnetterà mai. È la
    // classe di daemon randagi che `ai-bridge.mjs` racconta di aver già trovato
    // 28 volte, e contraddiceva il contratto scritto su `dispose()` stesso.
    if (this.disposed) throw new Error("ai-bridge: client chiuso");
    if (this.ready && this.socket && !this.socket.destroyed) return;
    if (this.connecting) return new Promise<void>((r) => this.readyResolvers.push(r));
    this.connecting = true;
    try {
      if (await this.tryConnect()) return;
      // SPAWN CAP, and it is not theoretical. If the connection never succeeds,
      // this branch spawns a detached daemon every ~3 seconds, forever.
      // Multiplied by the processes running the same loop, on 2026-08-13 it
      // produced 1612 daemons on one socket in twelve minutes: 36 GB of swap and
      // an unusable machine. Past the cap we fail LOUDLY, which is noisy in chat
      // but does not sink the box, and the window expires on its own so a
      // transient fault does not mute us forever.
      const now = Date.now();
      const recent = (recentSpawns.get(this.socketPath) ?? []).filter((t) => now - t < SPAWN_WINDOW_MS);
      if (recent.length >= SPAWN_MAX) {
        recentSpawns.set(this.socketPath, recent);
        throw new Error(
          `ai-bridge: already spawned ${recent.length} daemons on ${this.socketPath} in the last ${SPAWN_WINDOW_MS / 1000}s without connecting. Refusing to spawn more.`,
        );
      }
      recent.push(now);
      recentSpawns.set(this.socketPath, recent);
      // No daemon — spawn one (detached, survives our restart). Bun-native:
      // process.execPath is the same bun the server runs under. augmentPath so a
      // launchd-minimal PATH still resolves `claude` for the children later.
      try { fs.mkdirSync(this.storeDir, { recursive: true }); } catch { /* best effort */ }
      // Daemon stderr → a log file in the store dir, never "inherit": an
      // inherited fd survives in the detached daemon and holds OUR stderr open,
      // so a piped parent (test runner, `| tee`) never sees EOF and hangs. The
      // file fd is ours to close as soon as the child owns a copy.
      let logFd: number | null = null;
      try { logFd = fs.openSync(join(this.storeDir, "daemon.log"), "a"); } catch { /* log is optional */ }
      // --parent-pid is how the daemon knows we died: it CANNOT read that from
      // process.ppid, which Bun never refreshes after reparenting to init (Node
      // does). Without it the daemon's orphan monitor is dead code and every
      // abandoned daemon lives forever — 28 of them, up to 3 days old, were
      // found on one machine. See the monitor in ai-bridge.mjs.
      // Our OWN executable, never a runtime off PATH: in a checkout that is the
      // Bun running the server plus the sibling script, in the installed app it
      // is the compiled binary answering `--ai-bridge-daemon`. The old form
      // (execPath + a path that only exists in a checkout) started a second
      // TOPICS SERVER once bundled. See ai-bridge-daemon-argv.ts.
      const launch = aiBridgeDaemonLaunch();
      const child = spawn(
        launch.cmd,
        [
          ...launch.args,
          "--socket", this.socketPath,
          "--store-dir", this.storeDir,
          "--parent-pid", String(process.pid),
        ],
        // No gateway token: the daemon merges its own env into every `claude` it spawns.
        { detached: true, stdio: ["ignore", "ignore", logFd ?? "ignore"], env: { ...withoutGatewayToken(), PATH: augmentPath() } },
      );
      child.unref();
      if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* already closed */ } }
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(this.socketPath) && (await this.tryConnect())) break;
      }
      if (!this.ready) throw new Error("ai-bridge: failed to connect after spawning daemon");
    } finally {
      this.connecting = false;
      this.readyResolvers.forEach((r) => r());
      this.readyResolvers = [];
    }
  }

  private tryConnect(): Promise<boolean> {
    return new Promise((res) => {
      if (!fs.existsSync(this.socketPath)) { res(false); return; }
      const socket = net.connect(this.socketPath, () => {
        this.socket = socket;
        this.ready = true;
        this.lastPongAt = Date.now();
        this.connectedDaemonPid = null;
        this.setupReader(socket);
        this.startWatchdog();
        // Right away, not at the first watchdog beat: the pid is what lets an
        // orphaned daemon adopt this server (see the monitor in ai-bridge.mjs).
        this.send({ type: "ping", pid: process.pid, rid: ++this.ridSeq });
        console.log("[AI Bridge] Connected to daemon");
        res(true);
        // The re-attach callbacks belong to the CONNECTION, whoever opens it: tied to the reconnect
        // `close` schedules, its failure (under swap) left every live session deaf for minutes (T18).
        if (this.reconnectOwed) { this.reconnectOwed = false; queueMicrotask(() => { for (const cb of this.reconnectCbs) { try { cb(); } catch { /* handler own errors */ } } }); }
      });
      socket.on("error", () => res(false));
      setTimeout(() => { if (!this.ready) { socket.destroy(); res(false); } }, 1000);
    });
  }

  private setupReader(socket: net.Socket): void {
    // Il byte grezzo, non il frame: durante un replay lungo il daemon ci sta
    // versando addosso megabyte e l'ack che aspettiamo è in fondo alla coda.
    // Questo è il segnale «il ponte è VIVO» che distingue «tutto lento» da
    // «daemon morto» — per i waiter (vedi `arm`) e per il watchdog.
    socket.on("data", () => { this.lastByteAt = Date.now(); });
    const rl = createInterface({ input: socket });
    // THE READLINE RE-EMITS THE SOCKET'S ERROR, AND NOBODY WAS LISTENING.
    //
    // Bun from 1.3.8, like Node since v20, forwards every `error` of the input
    // stream onto the `Interface` itself. An `error` with no listener is
    // rethrown from `emit`, and this process has no `uncaughtException`
    // handler: a single `write EPIPE` here, the daemon hanging up while a
    // frame is in flight, took the server down instead of starting the
    // reconnect that `close` ten lines below already knows how to do.
    //
    // Measured, not deduced: CI run 35269750073, job 105366102078 of
    // 2026-09-17 at 20:20:37, test server dead with exit code 1 one line after
    // `[AI Bridge] socket closed - reconnecting`. Playwright reported it as
    // 68 failed and 235 never run, i.e. a crash wearing a red suite's costume.
    // The PTY bridge had already been cured of this (routes/terminal.ts), this
    // client had not.
    rl.on("error", () => { /* handled on the socket itself, see below */ });
    rl.on("line", (line: string) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      this.handleFrame(msg);
    });
    socket.on("close", () => {
      this.ready = false;
      this.socket = null;
      if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
      // Chi stava aspettando un ack su QUESTO socket non lo riceverà mai: la
      // risposta sarebbe arrivata da qui. Svegliarli subito è ciò che evita il
      // caso peggiore osservato — un hot-reload chiude il socket, un waiter
      // resta appeso al suo timer, e cinque secondi dopo un turno appena
      // cominciato muore con «ack timeout» in chat. L'errore è di CLASSE
      // connessione, quindi `request` lo ritenta invece di propagarlo.
      this.failWaiters(new BridgeConnectionLost("ai-bridge: connessione al daemon caduta"));
      if (this.disposed) return; // shut down deliberately — do NOT respawn
      console.log("[AI Bridge] socket closed — reconnecting");
      this.reconnectOwed = true;
      setTimeout(() => { this.ensureConnected().catch(() => { /* next call retries; the callbacks wait for it */ }); }, 500);
    });
    socket.on("error", () => { /* 'close' follows */ });
  }

  private handleFrame(msg: any): void {
    // One ack answers ONE request. Two requests of the same kind for the same
    // id wait on identical predicates; handing the frame to all of them gave a
    // resync sent after a `kill` the "alive" answer of an attach sent before
    // it, and a killed child was reported alive (CI run 36703298057).
    //
    // RID FIRST. A protocol-4 daemon echoes the `rid` of the request a reply
    // answers, and such a frame goes to that waiter or to nobody: a late ack
    // for a waiter that already gave up (the 90 s cap rejects without dropping
    // the socket) no longer lands on the next request of the same shape, and a
    // failed `write`'s error no longer rejects a spawn in flight for that id.
    //
    // FIFO FALLBACK for a frame without `rid`: a daemon older than protocol 4
    // (it outlives deploys) or a broadcast. The daemon reads a socket's lines
    // in order and answers each in the same tick, and waiters are armed in
    // send order, so wire order is the correlation: the OLDEST waiter it matches.
    //
    // A frame that echoes a waiter's rid but is not the answer it waits for
    // (an `error` to an attach or a list) REJECTS it: settling it with that
    // frame would read an error as "not alive" or as an empty list.
    if (msg.rid != null) this.ridEcho = true;
    const i = msg.rid != null
      ? this.waiters.findIndex((w) => w.rid === msg.rid)
      : this.waiters.findIndex((w) => w.pred(msg));
    if (i >= 0) {
      const [w] = this.waiters.splice(i, 1);
      clearTimeout(w.timer);
      if (w.pred(msg)) w.resolve(msg);
      else w.reject(new Error(`ai-bridge: ${msg.type === "error" ? msg.error ?? "error" : `unexpected ${msg.type}`}`));
    } else if (msg.rid != null && this.lateReplies.has(msg.rid)) {
      const late = this.lateReplies.get(msg.rid)!;
      this.lateReplies.delete(msg.rid);
      late(msg);
    }
    if (msg.type === "pong") {
      this.lastPongAt = Date.now();
      if (Number.isInteger(msg.pid)) this.connectedDaemonPid = msg.pid;
      // Demone sopravvissuto alla sessione grafica: ogni `claude` che fa nascere
      // dice «Not logged in». Si rifà solo a mani vuote (live 0), per non tagliare
      // un turno: SIGTERM, il 'close' riconnette e ensureConnected lo fa rinascere qui.
      if (msg.live === 0 && Number.isInteger(msg.pid) && bridgeOutsideGuiSession(msg.session, guiSessionName)) {
        console.warn(`[AI Bridge] daemon ${msg.pid} outside the GUI session (${JSON.stringify(msg.session)}): recycling it`);
        try { process.kill(msg.pid, "SIGTERM"); } catch { /* già morto */ }
      }
      return;
    }
    const id = msg.id as string | undefined;
    if (!id) return;
    // The ack closes the window at once, not when the spawn's promise settles:
    // the new child's own exit can sit right behind it in the same chunk, and
    // it must reach the handlers. Only the ack of the spawn in flight NOW
    // does: a `spawned` echoing the rid of an earlier spawn for this id (one
    // that gave up, or one a kill + respawn overtook) says nothing about it,
    // and the killed predecessor's exit may still be on its way.
    if (msg.type === "spawned" && (msg.rid == null || this.spawnsInFlight.get(id)?.rid === msg.rid)) { this.spawnsInFlight.delete(id); this.killed.delete(id); }
    const h = this.handlers.get(id);
    if (!h || this.killed.has(id)) return;
    switch (msg.type) {
      case "data": h.onData(Buffer.from(msg.chunk ?? "", "base64"), msg.offset ?? 0); break;
      case "stderr": h.onStderr?.(Buffer.from(msg.chunk ?? "", "base64")); break;
      case "exit":
        if (this.spawnsInFlight.has(id)) {
          console.warn(`[ai-bridge-client] exit of the replaced child of ${id} dropped: its successor is still being spawned`);
          break;
        }
        h.onExit?.(typeof msg.exitCode === "number" ? msg.exitCode : null, typeof msg.endOffset === "number" ? msg.endOffset : undefined);
        break;
    }
  }

  /**
   * Arma un waiter e restituisce anche la maniglia per ucciderlo: serve quando
   * il frame non parte, per non lasciarlo a scadere a vuoto.
   *
   * La deadline è sul SILENZIO. Il timer non è più un colpo solo a `timeoutMs`:
   * si sveglia ogni secondo e si chiede due cose prima di dichiarare perso
   * l'ack — il daemon ha mandato QUALCOSA di recente (anche per un'altra
   * sessione: è la prova che è vivo e sta solo smaltendo la coda)? e questo
   * risveglio è arrivato in orario, o eravamo fermi NOI? Solo se il ponte tace
   * davvero per `timeoutMs` il waiter rigetta — e rigetta con un errore
   * RITENTABILE, non più con una `Error` nuda che uccideva il turno.
   */
  private arm(rid: number, pred: (m: any) => boolean, timeoutMs: number, what: string, capMs = Math.max(MAX_ACK_WAIT_MS, timeoutMs)): { promise: Promise<any>; cancel: (e: Error) => void } {
    let entry!: Waiter;
    const promise = new Promise<any>((res, rej) => {
      const armedAt = Date.now();
      const hardDeadline = armedAt + capMs;
      let dueAt = armedAt + STALL_TICK_MS;
      const tick = (): void => {
        const now = Date.now();
        // Il risveglio è in ritardo oltre ogni tolleranza ⇒ il processo era
        // bloccato. Quel tempo non è silenzio del daemon: azzera il conto.
        if (now - dueAt > LOOP_STALL_FORGIVENESS_MS) entry.silentSince = now;
        dueAt = now + STALL_TICK_MS;
        const mute = now - Math.max(entry.silentSince, this.lastByteAt);
        if (mute < timeoutMs && now < hardDeadline) { entry.timer = setTimeout(tick, STALL_TICK_MS); return; }
        this.dropWaiter(entry);
        const muto = mute >= timeoutMs;
        const why = muto ? `muto da ${Math.round(mute / 1000)}s` : `tetto ${Math.round((hardDeadline - armedAt) / 1000)}s`;
        const late = muto || !this.ridEcho ? undefined : new Promise<unknown>((r) => this.lateReplies.set(rid, r));
        rej(new BridgeAckStalled(`ai-bridge: ack timeout (${what}, ${why})`, muto, late));
      };
      entry = { rid, pred, resolve: res, reject: rej, timer: setTimeout(tick, STALL_TICK_MS), silentSince: armedAt };
      this.waiters.push(entry);
    });
    return {
      promise,
      cancel: (e: Error) => { this.dropWaiter(entry); clearTimeout(entry.timer); entry.reject(e); },
    };
  }

  private dropWaiter(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
  }

  /** Chiude e dimentica il socket corrente, così il prossimo `ensureConnected`
   *  ne apre davvero uno nuovo. Il riaggancio automatico dell'evento `close`
   *  resta: questo serve a chi non può aspettarlo. */
  private dropSocket(): void {
    const s = this.socket;
    this.socket = null;
    this.ready = false;
    try { s?.destroy(); } catch { /* già andato */ }
  }

  /** Rigetta TUTTI i waiter in volo (socket caduto). */
  private failWaiters(err: Error): void {
    for (const w of this.waiters.splice(0, this.waiters.length)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    // A reply after the cap would have come on this socket too.
    for (const late of this.lateReplies.values()) late(null);
    this.lateReplies.clear();
    this.killed.clear();
  }

  /**
   * Manda un frame e aspetta il suo ack, con UN solo secondo tentativo se il
   * guasto è di connessione.
   *
   * Prima ogni chiamante faceva `ensureConnected()` → `waitFor()` → `send()`, e
   * `send()` su socket nullo scartava il frame IN SILENZIO con il waiter già
   * armato: nessuno avrebbe mai risposto, e l'unico esito possibile era il
   * timeout. La fessura fra l'ensureConnected e il write è larga quanto un
   * hot-reload del server, cioè quanto capita ogni giorno.
   */
  private async request(frame: object, pred: (m: any) => boolean, timeoutMs: number, what: string, onAttempt?: (rid: number) => void, attempts = REQUEST_ATTEMPTS, keepOnSilence = false): Promise<any> {
    let last: Error | null = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      await this.ensureConnected();
      // A fresh rid per attempt: the previous attempt's ack, if it ever
      // arrives, must not answer this one.
      const rid = ++this.ridSeq;
      onAttempt?.(rid);
      // An attach's cap does not grow to its silence window: the tests of the late ack scale the cap
      // down and keep a silence window a loaded runner cannot reach. With both at 300 ms, a daemon
      // starved for 300 ms read as dead, its socket was dropped with every late ack on it, and the
      // re-adopted turn closed cut (CI job 148671788808). In production the cap (90 s) is above every
      // silence window, so nothing changes there.
      const w = this.arm(rid, pred, timeoutMs, what, (frame as { type?: string }).type === "attach" ? MAX_ACK_WAIT_MS : undefined);
      if (!this.send({ ...frame, rid })) {
        w.cancel(new BridgeConnectionLost(`ai-bridge: ${what} non è partito (socket caduto)`));
      }
      try {
        return await w.promise;
      } catch (err: any) {
        // Un ack scaduto non è più un verdetto. Le tre richieste del ponte —
        // spawn, attach, list — sono idempotenti per costruzione (uno `spawn`
        // su una sessione viva la RIPRENDE, un `attach` rirende dallo stesso
        // offset), quindi rimandarle è sicuro; e visto che il waiter rigetta
        // solo dopo un silenzio VERO, qui non si arriva mai per lentezza.
        if (!isRetryableBridgeError(err)) throw err;
        const streamless = (frame as { type?: string }).type === "list";
        if (attempt === attempts - 1) {
          // Given up on for silence at its last attempt, an attach or a spawn still takes its
          // socket with it: the daemon answers it later all the same, and the replay would land in
          // whatever turn the session runs next (a CLI's exit tail fetched in vain, then a send on a
          // new process, which reads from offset 0). Not a probe (`keepOnSilence`): its process
          // folds the late replay, and if it is killed meanwhile the replay goes nowhere, see `killed`.
          if (err instanceof BridgeAckStalled && !streamless && !keepOnSilence) this.dropSocket();
          throw err;
        }
        last = err;
        console.warn(`[AI Bridge] ${what}: ${err.message} — riprovo (${attempt + 1}/${attempts - 1})`);
        // Il socket va BUTTATO prima di riprovare. `ensureConnected` si fida
        // di `ready` e di `destroyed`, e un socket può essere rotto senza
        // essere nessuno dei due (write che fallisce, peer sparito senza
        // FIN): senza questo, il secondo tentativo tornerebbe a scrivere
        // sullo stesso tubo morto e il ritentativo sarebbe finto.
        // Silence is not a death, though, for a `list`, which starts no stream: while anything
        // else still waits on this socket (a late reply, or a request with more patience, like a
        // scan's attach under its cap), dropping it fails them too, so the most patient waiter,
        // or the watchdog (ping/pong), decides. An attach or a spawn takes its socket with it,
        // as before: kept, the replay of an attach given up on lands later in whatever turn the
        // session runs next. So does a socket that failed a write, and one to a daemon that
        // echoes no rids (protocol < 4), whose answers match by shape: kept, the late answer to
        // this request would settle a newer one of the same shape, sent after a kill.
        if (err instanceof BridgeConnectionLost || !this.ridEcho || !streamless || (this.waiters.length === 0 && this.lateReplies.size === 0)) this.dropSocket();
        await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS * (attempt + 1)));
      }
    }
    throw last ?? new Error(`ai-bridge: ${what} fallito`);
  }

  /** `true` se il frame è davvero uscito sul filo. Un `false` va gestito dal
   *  chiamante: scartarlo in silenzio è come non averlo mai mandato. */
  private send(msg: object): boolean {
    const s = this.socket;
    if (!s || s.destroyed || !this.ready) return false;
    try { s.write(JSON.stringify(msg) + "\n"); return true; } catch { return false; }
  }

  /**
   * Il ping/pong esiste per accorgersi di un daemon MORTO. Il pong però viaggia
   * sulla stessa coda di tutto il resto: durante un riattacco pesante può
   * restare dietro decine di MB di replay e non tornare per un minuto, e il
   * watchdog leggeva quel ritardo come una morte.
   *
   * Il riciclo che ne seguiva era il moltiplicatore della raffica: buttare il
   * socket stacca OGNI attacco lato daemon, `onReconnect` li riattacca tutti
   * insieme, il nuovo socket si riempie degli stessi megabyte, e il pong
   * successivo ritarda di nuovo. Nel log di produzione questo anello gira due
   * volte dentro la raffica da 51 timeout.
   *
   * Un byte ricevuto di recente è la prova che serviva: il ponte c'è.
   */
  private startWatchdog(): void {
    if (this.watchdog) return;
    let dueAt = Date.now() + WATCHDOG_EVERY_MS;
    // Our own stalls since the bridge last spoke: taken off its silence, and
    // back to zero the moment it speaks again.
    let excusedMs = 0;
    let heardAt = 0;
    this.watchdog = setInterval(() => {
      if (!this.ready) return;
      const now = Date.now();
      const heard = Math.max(this.lastPongAt, this.lastByteAt);
      if (heard !== heardAt) { heardAt = heard; excusedMs = 0; }
      // A BEAT FAR LATER THAN ITS PERIOD MEASURES US, NOT THE BRIDGE. After a
      // loop that stood still for a minute (287 s measured on 25/09) this timer
      // runs before the socket's pending bytes are even read, so the pong and
      // the data of that minute look missing. Recycling there dropped a healthy
      // socket, and its reconnect then waited behind the next stall long enough
      // for the daemon's grace to run out and take the CLIs with it (card
      // 51fb9359). The same forgiveness the ack waiters apply (`arm`).
      //
      // The stall is SUBTRACTED from the silence, not a reason to start it
      // over: restarting it at every late beat excused, for ever, a daemon that
      // never answered while a stall of over 2 s landed on each beat (PR #147,
      // second review). A ceiling on wall time instead would bring the 287 s
      // case back.
      const late = now - dueAt;
      if (late > LOOP_STALL_FORGIVENESS_MS) excusedMs += late;
      dueAt = now + WATCHDOG_EVERY_MS;
      if (shouldRecycleSocket(now - excusedMs, this.lastPongAt, this.lastByteAt, PONG_TIMEOUT_MS)) {
        console.warn("[AI Bridge] watchdog: né pong né byte — riciclo il socket");
        try { this.socket?.destroy(); } catch { /* 'close' handles reconnect */ }
        return;
      }
      this.send({ type: "ping", pid: process.pid, rid: ++this.ridSeq });
    }, WATCHDOG_EVERY_MS);
    this.watchdog.unref?.();
  }

  // --- session ops ---

  registerHandlers(id: string, handlers: SessionHandlers): void { this.handlers.set(id, handlers); }
  unregister(id: string): void { this.handlers.delete(id); }

  /** Spawn (or, if a live session for `id` already exists, resume) a child. */
  async spawn(id: string, opts: SpawnOpts): Promise<{ pid: number; resumed: boolean }> {
    const token = { rid: 0 };
    this.spawnsInFlight.set(id, token);
    try {
      const m = await this.request(
        { type: "spawn", id, cliPath: opts.cliPath, args: opts.args, cwd: opts.cwd, env: opts.env },
        (f) => (f.type === "spawned" || f.type === "error") && f.id === id,
        SPAWN_ACK_TIMEOUT_MS,
        `spawn ${id}`,
        (rid) => { token.rid = rid; },
        undefined,
        true,
      ).catch(async (err: unknown) => {
        // The cap fired while the daemon was still sending other sessions' bytes: its `spawned` sits
        // behind them. Giving up made the caller run the turn in the server while the daemon started
        // a host nobody follows. Take the late ack for a bounded extra wait; drop the socket if none.
        if (!(err instanceof BridgeAckStalled) || !err.late) { if (err instanceof BridgeAckStalled) this.dropSocket(); throw err; }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gone = new Promise<null>((r) => { timer = setTimeout(() => r(null), SPAWN_LATE_ACK_MS); timer.unref?.(); });
        const late = await Promise.race([err.late, gone]);
        clearTimeout(timer);
        const f = late as { type?: string; id?: string } | null;
        if (f && (f.type === "spawned" || f.type === "error") && f.id === id) {
          console.warn(`[AI Bridge] spawn ${id}: ${err.message}, its late ack came, the spawn stands`);
          return f;
        }
        this.dropSocket();
        throw err;
      });
      if (m.type === "error") throw new Error(`ai-bridge spawn: ${m.error}`);
      return { pid: m.pid, resumed: m.resumed === true };
    } finally {
      if (this.spawnsInFlight.get(id) === token) this.spawnsInFlight.delete(id);
    }
  }

  /**
   * Re-attach to an existing session, replaying the store from `fromOffset`. One attempt is a probe (the lag
   * probe's): given up on for silence it never recycles the socket, since its live process folds the late replay.
   */
  async attach(id: string, fromOffset: number, attempts?: number, keepOnSilence = attempts === 1): Promise<AttachResult> {
    const attached = (f: unknown): f is AttachedFrame => (f as AttachedFrame | null)?.type === "attached" && (f as AttachedFrame).id === id;
    const m: AttachedFrame = await this.request({ type: "attach", id, fromOffset }, attached, ATTACH_ACK_TIMEOUT_MS, `attach ${id}`, undefined, attempts, keepOnSilence)
      .catch((err: unknown) => {
        // The cap's late reply, read as an attach: an `error` frame in its place is no ack.
        if (!(err instanceof BridgeAckStalled) || !err.late) throw err;
        throw new BridgeAckStalled(err.message, err.retryable, err.late.then((f) => (attached(f) ? attachResult(f) : null)));
      });
    return attachResult(m);
  }

  /**
   * `attach` for a replay that must not be cut: past the cap it takes the late ack instead of failing. The cap fires
   * while the replay is still arriving, and the daemon writes the ack right behind it on the same socket, so every
   * frame until then belongs to the replay. Failing there handed those frames to whoever folded them next.
   * Still fails when the socket goes first, or on a daemon that does not echo rids. Used by a re-adoption's scan
   * and rewinds, and by the tail fetch of a child that exited behind them (`attempts: 1`). Given up on for silence
   * it takes the socket with it even in one attempt: nothing folds its replay, which would land in the next turn.
   */
  async attachWhole(id: string, fromOffset: number, attempts?: number): Promise<AttachResult> {
    try {
      return await this.attach(id, fromOffset, attempts, false);
    } catch (err) {
      const late = err instanceof BridgeAckStalled ? ((await err.late) as AttachResult | null | undefined) : null;
      if (!late) throw err;
      console.warn(`[AI Bridge] attach ${id}: ${(err as Error).message}, with its replay still arriving: its late ack came, the attach stands`);
      return late;
    }
  }

  /**
   * Attach to an already-live session WITHOUT replaying its store: only what
   * the child emits from now on. `attach` has no "live-only" offset of its own
   * (and `fromOffset` is int32-coerced daemon-side, so a sentinel like
   * MAX_SAFE_INTEGER would wrap to 0 and replay everything) — so we read the
   * current `endOffset` from `list` and attach there. Bytes appended between
   * the two round-trips are still delivered: `attach` replays [from, endOffset]
   * as of when it lands. `attempts: 1` (the lag probe's): neither round trip recycles the socket.
   */
  async attachLive(id: string, attempts?: number): Promise<AttachResult & { fromOffset: number }> {
    const info = (await (attempts === 1 ? this.peekSessions() : this.list())).find((s) => s.id === id);
    const fromOffset = info?.endOffset ?? 0;
    return { ...(await this.attach(id, fromOffset, attempts)), fromOffset };
  }

  /**
   * I frame SENZA ack. Non aspettano risposta, quindi non passano da `request` —
   * ma «non aspetta risposta» non vuol dire «non importa se parte».
   *
   * `send()` torna `false` quando il socket è caduto, e scartare quel `false`
   * qui costava caro in due modi:
   *  · `signal("SIGINT")` è l'abort dell'utente. Il chiamante ha un catch
   *    dichiarato «load-bearing» (`claude-code.ts`, «a failed SIGINT means the
   *    turn is NOT actually cancelled») che non scattava MAI, perché `signal`
   *    non lanciava: chi premeva Stop non fermava niente e nessuno lo diceva.
   *  · `kill` cancellava l'handler anche a frame mai partito: il figlio `claude`
   *    restava vivo nel daemon, senza padrone né dal lato client né dal lato
   *    provider, per tutta la vita del server.
   *
   * Ora tornano un booleano onesto e `throwOnDrop` lo trasforma in eccezione per
   * chi ha una rete pronta a riceverla.
   */
  /** `mark`: the row this message answers, left in the store by a protocol-3 daemon (claude/row-turn.ts).
   *  The `rid` arms nothing: the daemon's error for a failed write echoes it, so no spawn waiter can take it. */
  write(id: string, data: string, mark?: string): void { this.throwOnDrop(this.send({ type: "write", id, data, rid: ++this.ridSeq, ...(mark ? { mark } : {}) }), `write ${id}`); }
  detach(id: string): void { this.send({ type: "detach", id }); }
  signal(id: string, sig: string): void { this.throwOnDrop(this.send({ type: "signal", id, signal: sig }), `signal ${sig} ${id}`); }

  kill(id: string): void {
    if (this.send({ type: "kill", id })) { this.handlers.delete(id); this.killed.add(id); return; }
    // Il frame non è uscito: l'handler NON si cancella ancora, o il figlio
    // resterebbe vivo e irraggiungibile. Si riaggancia e si rimanda una volta.
    // At the resend the handler goes only if it is still the killed child's: a successor spawned meanwhile keeps its own.
    const h = this.handlers.get(id);
    void this.ensureConnected()
      .then(() => { if (this.send({ type: "kill", id })) { if (this.handlers.get(id) === h) this.handlers.delete(id); this.killed.add(id); } })
      .catch(() => { /* client chiuso o daemon irraggiungibile: lo raccoglie il monitor orfani */ });
  }

  private throwOnDrop(uscito: boolean, cosa: string): void {
    if (!uscito) throw new BridgeConnectionLost(`ai-bridge: ${cosa} non è partito (socket caduto)`);
  }

  async list(): Promise<SessionInfo[]> {
    const m = await this.request({ type: "list" }, (f) => f.type === "list", ACK_TIMEOUT_MS, "list");
    return (m.sessions ?? []) as SessionInfo[];
  }

  /** `list` for a periodic probe: ONE attempt, so a slow answer never recycles the socket (`request` drops it
   *  before retrying), which under swap would detach every live session (T18, `probeStreamLag`). */
  async peekSessions(): Promise<SessionInfo[]> {
    return ((await this.request({ type: "list" }, (f) => f.type === "list", ACK_TIMEOUT_MS, "list (probe)", undefined, 1)).sessions ?? []) as SessionInfo[];
  }

  /** True if the daemon holds a session for `id` whose child is still alive. */
  async hasLiveSession(id: string): Promise<boolean> {
    try { return (await this.list()).some((s) => s.id === id && s.alive); }
    catch { return false; }
  }

  /** Called after a socket reconnect so the provider re-attaches live sessions. */
  onReconnect(cb: () => void): () => void {
    this.reconnectCbs.add(cb);
    return () => this.reconnectCbs.delete(cb);
  }

  /** Tear down the connection WITHOUT triggering the auto-reconnect (which would
   *  otherwise respawn the daemon). For a deliberate shutdown / test teardown. */
  dispose(): void {
    this.disposed = true;
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    try { this.socket?.destroy(); } catch { /* already gone */ }
    this.socket = null;
    this.ready = false;
    // Anche senza un evento `close` (socket già nullo) nessuno risponderà più:
    // lasciare i waiter appesi terrebbe in vita il processo di test fino al
    // timeout più lungo.
    this.failWaiters(new BridgeConnectionLost("ai-bridge: client chiuso"));
  }
}

/** Socket path: isolated per data-instance so a test server never touches prod's
 *  ai-bridge (mirrors terminal.ts getSocketPath). TOPICS_AI_BRIDGE_SOCKET is the
 *  E2E override. */
function computeSocketPath(): string {
  const override = process.env.TOPICS_AI_BRIDGE_SOCKET;
  if (override) return override;
  const dataDir = envDataDir();
  const basis = dataDir ? `${process.cwd()}\0${dataDir}` : process.cwd();
  const hash = createHash("md5").update(basis).digest("hex").slice(0, 8);
  return `/tmp/topics-ai-bridge-${hash}.sock`;
}

let singleton: AiBridgeClient | null = null;
export function getAiBridgeClient(): AiBridgeClient {
  if (!singleton) singleton = new AiBridgeClient();
  return singleton;
}

/** Test-only: drop the cached singleton so the next getAiBridgeClient() picks up
 *  a fresh socket/store from the current env. Prevents a prior test file's client
 *  (with a different TOPICS_AI_BRIDGE_SOCKET) leaking into a later one when many
 *  broker tests share one `bun test` process. No-op effect in production.
 * @internal
 */
export function __resetAiBridgeClientForTests(): void {
  try { singleton?.dispose(); } catch { /* best effort */ }
  singleton = null;
}
