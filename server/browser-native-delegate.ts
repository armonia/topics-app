/**
 * Native-pane agent delegation transport (Tauri).
 *
 * On Electron the server drives the browser pane directly via CDP; on Tauri the
 * pane is a native WKWebView the server can't reach (no CDP endpoint). This module
 * is the seam that lets a Tauri client register itself as the EXECUTOR for its own
 * pane's contextId, so the agent's browser tool-calls are forwarded to that client
 * over the existing /ws/browser/:contextId socket and run there via the native
 * `browser_*` Tauri commands, with the result piped back.
 *
 * Pure + transport-agnostic: the WS `send` is injected at register time and the
 * inbound results are fed in via `resolveOp`, so the protocol logic is unit-tested
 * without any live socket. The `nowMs`/`setTimer` seam keeps the timeout testable.
 */

export interface BrowserOpMessage {
  type: 'browser_op';
  opId: string;
  tool: string;
  args: unknown;
}

export interface BrowserOpResult {
  opId: string;
  result?: unknown;
  error?: string;
}

type SendFn = (msg: BrowserOpMessage) => void;

interface Pending {
  contextId: string;
  owner?: unknown;
  resolve: (value: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type PaneWait = 'none' | 'returned' | 'lost' | 'pending' | 'aborted';

export interface NativeDelegateRegistry {
  /** Mark a contextId as client-executed and store its outbound `send`.
   *  `owner` identifies WHICH socket registered (the ws object itself works).
   *
   *  NON è più un last-write-wins incondizionato. `unregister` aveva una guardia
   *  di proprietà e `register` no: chiunque potesse aprire `/ws/browser/:ctx` su
   *  loopback col contextId di UN'ALTRA pane ne diventava l'esecutore,
   *  sovrascrivendo la registrazione legittima e ricevendo le sue tool-call —
   *  fra cui `browser_load_state`, cioè lo stato di sessione e i cookie. Avere
   *  la guardia sulla rimozione e non sull'aggiunta era un'asimmetria, non una
   *  decisione.
   *
   *  La regola ora: un secondo registrante su un contextId OCCUPATO E VIVO
   *  viene rifiutato. Vivo lo dice `isOwnerAlive`, che il chiamante inietta
   *  (per un WS: `readyState === OPEN`) — ed è ciò che tiene in piedi la
   *  riconnessione, il caso che la guardia di `unregister` esiste per
   *  proteggere: quando una pane riconnette, il socket vecchio è già chiuso,
   *  quindi non è vivo e il subentro è legittimo.
   *
   *  Senza `isOwnerAlive` non si può distinguere un subentro legittimo da un
   *  dirottamento: in quel caso si consente (comportamento storico) ma lo si
   *  LOGGA, così un chiamante non aggiornato si vede.
   *
   *  @returns `true` se la registrazione è stata accettata. */
  register(contextId: string, send: SendFn, owner?: unknown, isOwnerAlive?: (next?: unknown) => boolean): boolean;
  /** Drop a contextId (client disconnected / pane closed). Rejects its in-flight ops.
   *  When `owner` is passed and doesn't match the CURRENT registration's owner,
   *  this is a no-op: it means a newer socket already re-registered (reconnect)
   *  and the caller is only cleaning up a stale/older socket — killing the fresh
   *  registration would silently reroute agent ops to the headless Playwright
   *  context instead of the user's live native pane. */
  unregister(contextId: string, owner?: unknown): void;
  /** `unregister` for a pane that was NOT closed on purpose (frozen window, dead
   *  socket): it will knock again, so the next tool call waits for it. */
  drop(contextId: string, owner?: unknown): void;
  /** `dropped`: expected back. `lost`: it did not come back in time, and stays
   *  lost until it registers again or somebody opens a page there on purpose. */
  paneState(contextId: string): 'dropped' | 'lost' | undefined;
  /** How many times this pane has dropped. A call compares it before and after:
   *  a pane already back by the time its op fails still counts. */
  dropCount(contextId: string): number;
  /** Wait for a dropped pane. Resolves at once for any other context; `pending`
   *  is the caller's own `timeoutMs` running out first. */
  awaitReturn(contextId: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<PaneWait>;
  /** Did the pane come back since the last call, with nobody waiting to hear it? */
  takeReturnNotice(contextId: string): boolean;
  /** A page was opened on purpose over a lost pane: stop refusing actions. */
  forgetLost(contextId: string): void;
  /** How long a dropped pane is expected back before it counts as lost. */
  returnTimeoutMs: number;
  /** Is this contextId currently client-delegated (a live native pane)? */
  isDelegated(contextId: string): boolean;
  /** Forward a tool-call to the client and await its reply (or a timeout error). */
  delegateOp(contextId: string, tool: string, args: unknown): Promise<unknown>;
  /** Feed an inbound `browser_op_result` from its registered socket. */
  resolveOp(res: BrowserOpResult, owner?: unknown): void;
  /** Count of registered contexts (introspection / tests). */
  size(): number;
  /** Ids of every currently client-delegated (live native) pane. This map IS
   *  the inventory of live WKWebView panes — every native pane registers here on
   *  mount — so the tab-inventory (browser-tab-inventory.ts) enumerates it. */
  listDelegated(): string[];
}

export interface CreateRegistryOpts {
  /** Op timeout in ms (default 30s). */
  timeoutMs?: number;
  /** Default 35s: measured returns reached 31.9s, and the MCP request that
   *  waits gives up at 45s. */
  returnTimeoutMs?: number;
  /** Injectable id generator so tests are deterministic (default: random UUID). */
  genOpId?: () => string;
}

export function createNativeDelegateRegistry(opts: CreateRegistryOpts = {}): NativeDelegateRegistry {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const genOpId = opts.genOpId ?? (() => crypto.randomUUID());

  const senders = new Map<string, { send: SendFn; owner?: unknown; isOwnerAlive?: (next?: unknown) => boolean }>();
  // opId → pending resolver. We resolve (never reject) with an {error} object so a
  // timeout/disconnect surfaces to the agent as a structured tool error, matching
  // how the CDP/Playwright handlers report failures.
  const pending = new Map<string, Pending>();

  const dropped = new Map<string, { waiters: Set<(state: PaneWait) => void>; timer: ReturnType<typeof setTimeout> }>();
  const drops = new Map<string, number>();
  const lost = new Set<string>();
  const returnNotices = new Set<string>();

  /** End the wait for one context, if there is one, telling every waiter how. */
  function endDrop(contextId: string, state: PaneWait): boolean {
    const drop = dropped.get(contextId);
    if (!drop) return false;
    clearTimeout(drop.timer);
    dropped.delete(contextId);
    for (const wake of drop.waiters) wake(state);
    return true;
  }

  /** Remove the executor and fail the ops that were on their way to it. */
  function remove(contextId: string): void {
    senders.delete(contextId);
    for (const [opId, p] of pending) {
      if (p.contextId === contextId) {
        clearTimeout(p.timer);
        pending.delete(opId);
        p.resolve({ error: 'native browser pane disconnected' });
      }
    }
  }

  function settle(opId: string, value: unknown): void {
    const p = pending.get(opId);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(opId);
    p.resolve(value);
  }

  const registry: NativeDelegateRegistry = {
    returnTimeoutMs: opts.returnTimeoutMs ?? 35_000,
    register(contextId, send, owner, isOwnerAlive) {
      const current = senders.get(contextId);
      // Ri-registrazione dello STESSO socket: è un refresh, sempre lecita.
      const sameOwner =
        current !== undefined && owner !== undefined && current.owner === owner;
      if (current && !sameOwner) {
        // C'è già un esecutore. Subentrare è legittimo solo se quello vecchio
        // non c'è più (riconnessione: il socket precedente è chiuso).
        const alive = current.isOwnerAlive?.(owner);
        if (alive === true) {
          console.warn(
            `[native-delegate] registrazione RIFIUTATA su ${contextId}: ` +
              `un esecutore vivo lo serve già. Un secondo socket che si registra su un ` +
              `contextId occupato ne dirotterebbe le tool-call (incluso browser_load_state).`,
          );
          return false;
        }
        if (alive === undefined) {
          // Nessun modo di sapere se il vecchio è vivo → si consente, come da
          // comportamento storico, ma non in silenzio: è un chiamante che non
          // inietta `isOwnerAlive`, e va aggiornato.
          console.warn(
            `[native-delegate] subentro su ${contextId} senza prova di liveness del ` +
              `precedente esecutore: il chiamante non passa isOwnerAlive.`,
          );
        }
      }
      senders.set(contextId, { send, owner, isOwnerAlive });
      const wasLost = lost.delete(contextId);
      if (endDrop(contextId, 'returned') || wasLost) returnNotices.add(contextId);
      return true;
    },
    unregister(contextId, owner) {
      // Ownership guard (reconnect race): if the caller identifies itself and a
      // DIFFERENT socket now owns the registration, leave it alone. Concrete
      // sequence this prevents: pane reconnects and re-registers on a new WS →
      // up to 90s later the heartbeat reaper (or the old socket's late `close`)
      // fires unregister for the OLD socket → without the guard it would drop
      // the fresh registration. In-flight ops sent via the old socket simply
      // hit their own 30s timeout.
      const current = senders.get(contextId);
      if (owner !== undefined && current !== undefined && current.owner !== owner) return;
      // Closed on purpose: nothing to wait for. A late close of a socket that was
      // already dropped identifies an owner and finds nobody: it forgets nothing.
      if (owner === undefined || current !== undefined) {
        endDrop(contextId, 'none');
        lost.delete(contextId);
        returnNotices.delete(contextId);
      }
      remove(contextId);
    },
    drop(contextId, owner) {
      const current = senders.get(contextId);
      if (!current || (owner !== undefined && current.owner !== owner)) return;
      // Marked BEFORE the in-flight ops are failed: their callers read the mark.
      endDrop(contextId, 'none');
      const timer = setTimeout(() => {
        lost.add(contextId);
        endDrop(contextId, 'lost');
      }, this.returnTimeoutMs);
      timer.unref?.();
      dropped.set(contextId, { waiters: new Set(), timer });
      drops.set(contextId, (drops.get(contextId) ?? 0) + 1);
      remove(contextId);
    },
    paneState(contextId) {
      if (dropped.has(contextId)) return 'dropped';
      return lost.has(contextId) ? 'lost' : undefined;
    },
    dropCount(contextId) {
      return drops.get(contextId) ?? 0;
    },
    awaitReturn(contextId, { signal, timeoutMs: ownMs } = {}) {
      if (signal?.aborted) return Promise.resolve('aborted');
      const drop = dropped.get(contextId);
      if (!drop) return Promise.resolve('none');
      return new Promise<PaneWait>((resolve) => {
        const done = (state: PaneWait) => {
          drop.waiters.delete(done);
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve(state);
        };
        const onAbort = () => done('aborted');
        const timer = ownMs === undefined ? undefined : setTimeout(() => done('pending'), ownMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        drop.waiters.add(done);
      });
    },
    takeReturnNotice(contextId) {
      return returnNotices.delete(contextId);
    },
    forgetLost(contextId) {
      lost.delete(contextId);
    },
    isDelegated(contextId) {
      return senders.has(contextId);
    },
    delegateOp(contextId, tool, args) {
      const send = senders.get(contextId)?.send;
      if (!send) return Promise.resolve({ error: 'no native executor for context' });
      const owner = senders.get(contextId)?.owner;
      const opId = genOpId();
      return new Promise<unknown>((resolve) => {
        const timer = setTimeout(() => {
          if (pending.has(opId)) {
            pending.delete(opId);
            resolve({ error: `native browser op '${tool}' timed out` });
          }
        }, timeoutMs);
        pending.set(opId, { contextId, owner, resolve, timer });
        try {
          send({ type: 'browser_op', opId, tool, args });
        } catch {
          settle(opId, { error: 'failed to send op to native pane' });
        }
      });
    },
    resolveOp(res, owner) {
      if (!res || typeof res.opId !== 'string') return;
      const op = pending.get(res.opId);
      if (!op || op.owner !== owner || senders.get(op.contextId)?.owner !== owner) return;
      settle(res.opId, res.error !== undefined ? { error: res.error } : res.result);
    },
    size() {
      return senders.size;
    },
    listDelegated() {
      return [...senders.keys()];
    },
  };
  return registry;
}

/** Process-wide singleton used by the live server (routes wire register/resolve,
 *  the dispatcher calls isDelegated/delegateOp). Tests use createNativeDelegateRegistry. */
export const nativeDelegateRegistry = createNativeDelegateRegistry();

/**
 * Server /ws/browser inbound classifier for the two delegation frames. Extracted
 * from server.ts so the REAL handler logic is unit-tested without booting the
 * server: `register_native_executor` registers this socket's `send`,
 * `browser_op_result` resolves the pending op. Returns what it did (or null if the
 * frame isn't ours — the caller then falls through to the streaming Zod parse).
 * The caller still owns socket-specific side-effects (e.g. tearing down the
 * screencast on 'registered').
 */
export function handleNativeDelegationFrame(
  raw: unknown,
  contextId: string,
  send: SendFn,
  registry: NativeDelegateRegistry,
  owner?: unknown,
  isOwnerAlive?: (next?: unknown) => boolean,
): 'registered' | 'rejected' | 'result' | 'released' | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as { type?: string; opId?: string; result?: unknown; error?: string };
  if (m.type === 'release_native_executor') {
    // Let go on purpose: nothing to wait for (contrast `drop`).
    if (owner !== undefined) registry.unregister(contextId, owner);
    return 'released';
  }
  if (m.type === 'register_native_executor') {
    // 'rejected' quando un esecutore vivo serve gia questo contextId: chi
    // chiama deve poterlo dire al socket invece di credersi registrato.
    return registry.register(contextId, send, owner, isOwnerAlive) ? 'registered' : 'rejected';
  }
  if (m.type === 'browser_op_result' && typeof m.opId === 'string') {
    registry.resolveOp({ opId: m.opId, result: m.result, error: m.error }, owner);
    return 'result';
  }
  return null;
}

const NATIVE_DELEGATE_FRAME_TYPES = new Set([
  'register_native_executor',
  'release_native_executor',
  'browser_op_result',
  'take_control',
  'native_dom_host',
  'host_dom_events',
  // A large batch of the same events, in pieces the mirror puts back together (NATIVE-HOST-05).
  'host_dom_events_chunk',
  'host_page',
  'host_local_use',
  // The Mac's own switch: stop sharing its page, or share it again.
  'set_native_host_sharing',
]);

/** Native executor sockets accept only their protocol frames. */
export function isNativeDelegateFrameAllowed(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' && NATIVE_DELEGATE_FRAME_TYPES.has(type);
}
