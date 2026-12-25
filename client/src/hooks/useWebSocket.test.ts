/**
 * IL CANE DA GUARDIA SUL `pong`, guidato attraverso l'hook vero.
 *
 * Il guasto: il client mandava un `ping` ogni 30 secondi e non guardava MAI la
 * risposta. Su una connessione mezza aperta — il server ucciso di netto, il Mac
 * che dorme, Tailscale che cade — la socket resta `readyState === OPEN` e il
 * `send` non solleva niente. Nessun evento scatta: `onclose` non arriva, il
 * backoff non parte, e la board continua a mostrare lo stato di prima del
 * guasto finche' qualcuno non ricarica la pagina. Un ping senza qualcuno che
 * aspetti la risposta e' una lettera spedita a un indirizzo vuoto.
 *
 * PERCHE' L'HOOK E NON UNA FUNZIONE PURA. La sottrazione fra due istanti non e'
 * la cosa che si puo' rompere: cio' che si rompe e' il CABLAGGIO — il `pong`
 * datato dopo la validazione (dove uno schema mancante lo scarterebbe), il
 * `lastPongAt` non azzerato alla riapertura (e allora una socket nuova nasce
 * gia' scaduta e si chiude al primo giro), il timer che continua a chiamare
 * `close` a vuoto. Sono tutti difetti che una funzione pura passa a pieni voti.
 *
 * I timer sono finti e `Date.now` pure: l'orologio lo muove il test, cosi' le
 * soglie si provano in millisecondi invece che in minuti.
  * @covers RUNTIME-12
 */
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import * as React from 'react';
import { mount } from '../test/reactHarness';
import { useWebSocket } from './useWebSocket';
import { useReconnectCatchUp } from './useReconnectCatchUp';
import { subscribeLifecycle } from '../lib/wsFrameBus';
import { useRefMirror } from './useRefMirror';
import { connectionProgress, describeConnection, OUTAGE_QUIET_MS } from '../lib/connectionProgress';

const g = globalThis as unknown as Record<string, unknown>;

/** La socket che il test guida a mano. Nessuna rete, nessun evento vero. */
class SocketFinta {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = SocketFinta.CONNECTING;
  readonly inviati: string[] = [];
  chiusure = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { socket.push(this); }
  send(d: string): void { this.inviati.push(d); }
  close(): void { this.chiusure += 1; this.readyState = SocketFinta.CLOSING; }
  /** Il server ha accettato: e' qui che l'hook arma il ping. */
  apri(): void { this.readyState = SocketFinta.OPEN; this.onopen?.(); }
  consegna(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }); }
  /** I frame che il client ha spedito, decodificati. */
  tipiInviati(): string[] { return this.inviati.map((s) => (JSON.parse(s) as { type: string }).type); }
}

let socket: SocketFinta[] = [];
/** Le richiamate di `setInterval` ancora armate: le fa scattare il test. */
let intervalli = new Map<number, () => void>();
/** Idem per i `setTimeout`: catturati, e fatti scattare solo su richiesta. */
let timeout = new Map<number, { fn: () => void; ms: number; at?: number }>();
let orologio = 0;

const salvati: Record<string, unknown> = {};
const realDateNow = Date.now;

beforeEach(() => {
  connectionProgress.reset();
  socket = [];
  intervalli = new Map();
  timeout = new Map();
  orologio = 1_700_000_000_000;

  for (const k of ['WebSocket', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'window', 'document']) {
    salvati[k] = g[k];
  }

  // Si innesta su una finestra che un altro file del suite potrebbe aver gia'
  // installato, invece di sostituirla: in questo repo la finestra finta e' di
  // processo, e sovrascriverne una che un altro modulo ha gia' catturato e' il
  // modo in cui un sottoinsieme della suite diventa rosso da solo.
  const w = (g.window as Record<string, unknown> | undefined) ?? {};
  w.location ??= { protocol: 'http:', host: '127.0.0.1:3333' };
  w.addEventListener ??= () => {};
  w.removeEventListener ??= () => {};
  g.window = w;
  const d = (g.document as Record<string, unknown> | undefined) ?? {};
  d.hidden ??= false;
  d.addEventListener ??= () => {};
  d.removeEventListener ??= () => {};
  g.document = d;

  g.WebSocket = SocketFinta;
  let seq = 0;
  g.setInterval = (fn: () => void) => { intervalli.set(++seq, fn); return seq; };
  g.clearInterval = (id: number) => { intervalli.delete(id); };
  // I `setTimeout` dell'hook (la grazia sullo stato, il timer di offline, il
  // backoff di riconnessione) si catturano e non si eseguono da soli:
  // lasciarli veri lascerebbe timer vivi dopo il test. Restano pero'
  // RAGGIUNGIBILI: `scattaITimeout()` li fa partire quando un test ha bisogno
  // di guardare cosa succede DOPO la grazia. Chi non lo chiama vede il
  // comportamento di prima, cioe' nessun timer che scatta.
  let seqT = 0;
  g.setTimeout = (fn: () => void, ms?: number) => { timeout.set(++seqT, { fn, ms: ms ?? 0, at: orologio }); return seqT; };
  g.clearTimeout = (id: number) => { timeout.delete(id); };
  Date.now = () => orologio;
});

afterEach(() => {
  for (const [k, v] of Object.entries(salvati)) {
    if (v === undefined) delete g[k]; else g[k] = v;
  }
  Date.now = realDateNow;
});

/** Fa scattare ogni intervallo armato, una volta. */
function beatTimer(): void {
  for (const fn of [...intervalli.values()]) fn();
}

/**
 * Fa scattare i `setTimeout` in attesa, una volta ciascuno. Serve ai test che
 * guardano oltre la GRAZIA di tre secondi con cui `displayStatus` nasconde i
 * cali brevi: senza, lo stato che l'hook espone resta `connected` per
 * costruzione e non si puo' misurare niente su di esso.
 */
function scattaITimeout(): void {
  const armati = [...timeout.entries()];
  timeout.clear();
  for (const [, t] of armati) t.fn();
}

/**
 * Fire only the timers due within `ms`, leaving the longer ones armed.
 *
 * The reconnect that this repository actually performs is the SHORT one: a
 * backoff of one second against a three-second grace on the exposed status.
 * Firing every pending timer would also expire that grace, i.e. would test a
 * drop nobody has: the interesting window is the one where the status never
 * stops saying `connected`.
 */
function fireTimersUpTo(ms: number): void {
  for (const [id, t] of [...timeout.entries()]) {
    if (t.ms <= ms) { timeout.delete(id); t.fn(); }
  }
}

function guida(): { api: () => ReturnType<typeof useWebSocket>; smonta: () => void } {
  const scatola: { current: ReturnType<typeof useWebSocket> | null } = { current: null };
  function Sonda(): null {
    const live = useWebSocket();
    React.useEffect(() => { scatola.current = live; });
    return null;
  }
  const h = mount(React.createElement(Sonda));
  return {
    api: () => {
      if (!scatola.current) throw new Error('useWebSocket non e\' montato');
      return scatola.current;
    },
    smonta: () => h.unmount(),
  };
}

describe('il polso della connessione WS', () => {
  test('senza risposta al ping la socket viene CHIUSA, e la riconnessione riparte', () => {
    // Il guasto vero: `readyState` resta OPEN per sempre, quindi solo una
    // chiusura decisa da noi puo' rimettere in moto il backoff.
    const { smonta } = guida();
    const ws = socket[0]!;
    ws.apri();

    orologio += 40_000;
    beatTimer();
    expect(ws.chiusure).toBe(0);           // 40s di silenzio non bastano
    expect(ws.tipiInviati()).toContain('ping');

    orologio += 40_000;                    // 80s dall'ultimo segno di vita
    beatTimer();
    expect(ws.chiusure).toBe(1);
    smonta();
  });

  test('un `pong` fa ripartire il conto: una connessione viva non viene chiusa', () => {
    const { smonta } = guida();
    const ws = socket[0]!;
    ws.apri();

    orologio += 60_000;
    ws.consegna({ type: 'pong' });         // il server risponde: e' vivo
    orologio += 60_000;                    // 120s dall'apertura, 60 dal pong

    beatTimer();
    expect(ws.chiusure).toBe(0);
    // …e senza quel `pong` la stessa distanza dall'apertura avrebbe chiuso:
    // e' la prova che a contare e' la RISPOSTA, non il tempo dall'apertura.
    orologio += 80_000;
    beatTimer();
    expect(ws.chiusure).toBe(1);
    smonta();
  });

  test('il `pong` conta come segno di vita anche se lo schema lo scartasse', () => {
    // E' datato PRIMA della validazione, e non prosegue: un frame di keepalive
    // non ha niente da dire ai sottoscrittori, e non deve dipendere dal
    // registro degli schemi per tenere viva la connessione.
    const { api, smonta } = guida();
    const ws = socket[0]!;
    ws.apri();
    const visti: string[] = [];
    api().onMessage((m) => visti.push((m as { type: string }).type));

    ws.consegna({ type: 'pong' });
    ws.consegna({ type: 'topics:updated' });

    expect(visti).toEqual(['topics:updated']);
    smonta();
  });

  test('il timer scaduto si spegne: nessuna raffica di `close` sulla stessa socket', () => {
    // Fra la chiusura e l'`onclose` del browser passa del tempo. Se
    // l'intervallo restasse armato, ogni trenta secondi ripeterebbe la
    // chiusura di una socket che sta gia' morendo.
    const { smonta } = guida();
    const ws = socket[0]!;
    ws.apri();

    orologio += 80_000;
    beatTimer();
    expect(ws.chiusure).toBe(1);

    orologio += 80_000;
    beatTimer();
    expect(ws.chiusure).toBe(1);
    smonta();
  });

  test("chiudere non basta: lo stato LASCIA `connected` anche se `onclose` non arriva mai", () => {
    // IL DIFETTO, misurato il 20/08/2026 staccando la rete per 110 secondi.
    // A 90s il cane da guardia scatta e chiama `close()`, ma senza rete
    // l'handshake non si completa: la socket resta in `CLOSING` e `onclose`
    // NON SCATTA. Tutto cio' che ripartiva da quell'evento restava fermo.
    //
    // Due conseguenze, entrambe viste a schermo:
    //   · l'indicatore «Offline» della barra di stato non compariva mai,
    //     perche' si disegna solo quando lo stato non e' `connected`;
    //   · al ritorno della rete la coda dei messaggi in uscita non si
    //     svuotava. Quell'effetto (`usePanelLifecycle`) guarda la
    //     TRANSIZIONE verso `connected`, e lo stato non se n'era mai andato:
    //     il messaggio restava sotto la scritta «It will send when
    //     reconnected», che quindi era una promessa non mantenuta.
    //
    // `SocketFinta.close()` non chiama `onclose`, quindi questo test E' la
    // socket senza rete. Prima della correzione lo stato restava `connected`.
    const { api, smonta } = guida();
    const ws = socket[0]!;
    ws.apri();
    expect(api().status).toBe('connected');

    orologio += 80_000;
    beatTimer();

    expect(ws.chiusure).toBe(1);
    // La grazia di `displayStatus` tiene ancora `connected` per tre secondi:
    // e' voluta, serve a non far lampeggiare la barra su un singhiozzo.
    scattaITimeout();
    expect(api().status).not.toBe('connected');
    smonta();
  });

  test("una connessione NUOVA nasce col polso azzerato, non gia' scaduta", () => {
    // Il caso del Mac che dorme: al risveglio sono passate ore. Se il conto non
    // ripartisse dall'apertura, ogni socket nuova si chiuderebbe al primo giro
    // del timer, in un ciclo di riconnessioni che non finisce mai.
    const { api, smonta } = guida();
    socket[0]!.apri();

    orologio += 3 * 3_600_000;             // tre ore di sonno
    api().reconnect();
    const nuova = socket[1]!;
    expect(nuova).toBeDefined();
    nuova.apri();

    orologio += 10_000;
    beatTimer();
    expect(nuova.chiusure).toBe(0);
    expect(nuova.tipiInviati()).toContain('ping');
    smonta();
  });
});

/**
 * THE CATCH-UP THE NEW SOCKET OWES, and why the connection status could not
 * order it.
 *
 * A socket that drops and comes back one second later is invisible to the
 * status this hook exposes: `displayStatus` holds `connected` for three
 * seconds on purpose, so the status bar does not blink on a hiccup. Everything
 * that hung off the `!== connected` to `connected` edge therefore never ran on
 * the ordinary reconnection: the outbound queue stayed full, the open chat
 * kept showing the turn it had before the drop, and the server heard no
 * `presence:announce` from a window that was, for it, holding no topic at all.
 *
 * The socket knows what the status hides, so the trigger is the re-open.
 * @covers RUNTIME-20
 */
describe('the catch-up after a reconnect nobody sees', () => {
  test('a one-second drop: the new socket catches up once', () => {
    const done: string[] = [];
    const openPanelsRef = { current: ['t1', 't2'] };
    const topicsRef = { current: { t1: { sessionKey: 's1' }, t2: { sessionKey: 's2' } } };
    let statusEdges = 0;
    let seenStatus = '';

    function Probe(): null {
      const live = useWebSocket();
      useReconnectCatchUp({
        drainQueue: () => done.push('drain'),
        loadTopics: () => done.push('topics'),
        loadHistory: (key: string) => done.push(`history:${key}`),
        refreshPreviews: () => done.push('previews'),
        openPanelsRef,
        topicsRef,
      });
      // Presence re-announce, wired exactly as usePanelLifecycle wires it.
      const sendRef = useRefMirror(live.sendWS);
      React.useEffect(() => subscribeLifecycle((event) => {
        if (event === 'open') sendRef.current({ type: 'presence:announce', windowId: 'w1', topicIds: ['t1'] } as never);
      }), [sendRef]);
      // The OLD trigger, kept here only to measure that it stays silent.
      const prev = React.useRef(live.status);
      React.useEffect(() => {
        seenStatus = live.status;
        if (prev.current !== 'connected' && live.status === 'connected') statusEdges += 1;
        prev.current = live.status;
      }, [live.status]);
      return null;
    }

    const h = mount(React.createElement(Probe));
    const prima = socket[0]!;
    prima.apri();
    done.length = 0;
    statusEdges = 0;

    // The drop the browser does report, then the backoff: one second, well
    // inside the grace. The three-second timer stays armed on purpose.
    prima.readyState = SocketFinta.CLOSED;
    prima.onclose?.();
    fireTimersUpTo(1000);

    const nuova = socket[1]!;
    expect(nuova, 'the backoff opened a second socket').toBeDefined();
    nuova.apri();

    // The status is no longer debounced (CONNECTION-PROGRESS-01): the drop is
    // seen, and the catch-up still runs once, from the re-open.
    expect(seenStatus).toBe('connected');
    expect(statusEdges, 'the drop is visible as one edge').toBe(1);
    // `previews`: the sidebar line of a chat that got messages while the socket
    // was down is fed by the very `message:new` the drop lost.
    expect(done).toEqual(['drain', 'topics', 'previews', 'history:s1', 'history:s2']);
    expect(nuova.tipiInviati()).toContain('presence:announce');
    h.unmount();
  });

  test('a pane opened while the socket was down is the one that reloads', () => {
    // The refs are read at re-open, not captured at subscribe time: the
    // subscription is registered once and must not go stale.
    const done: string[] = [];
    const openPanelsRef = { current: ['t1'] };
    const topicsRef = { current: { t1: { sessionKey: 's1' }, t9: { sessionKey: 's9' } } };
    function Probe(): null {
      useWebSocket();
      useReconnectCatchUp({
        drainQueue: () => {},
        loadTopics: () => {},
        loadHistory: (key: string) => done.push(key),
        openPanelsRef,
        topicsRef,
      });
      return null;
    }
    const h = mount(React.createElement(Probe));
    socket[0]!.apri();
    // The bus counts opens for the whole page, so the boot open of this probe
    // can already be a re-open: what is measured starts after it.
    done.length = 0;

    socket[0]!.readyState = SocketFinta.CLOSED;
    socket[0]!.onclose?.();
    openPanelsRef.current = ['t9'];
    fireTimersUpTo(1000);
    socket[1]!.apri();

    expect(done).toEqual(['s9']);
    h.unmount();
  });
});

/**
 * The hook drives the store the alarm reads: these fail if a single
 * `connectionProgress.*` call is removed from the hook.
 * @covers CONNECTION-PROGRESS-01
 */
describe('the connection phases, driven through the real hook', () => {
  function Probe(): null { useWebSocket(); return null; }
  const phase = () => describeConnection(connectionProgress.get(), Date.now())?.phase ?? null;

  test('boot, drop, offline after 10 s of failed retries, resync, back', () => {
    const h = mount(React.createElement(Probe));
    // The first dial stays quiet for OUTAGE_QUIET_MS, then is named.
    expect(describeConnection(connectionProgress.get(), Date.now() + 60_000)?.phase).toBe('connecting');
    socket[0]!.apri();
    expect(phase(), 'a healthy boot shows nothing').toBeNull();
    socket[0]!.consegna({ type: 'welcome', clientId: 'c1', serverVersion: '2.4.0' });
    socket[0]!.consegna({ type: 'ui-state:init', data: {}, meta: {} });

    // The drop is named once it has outlived the quiet time.
    const droppedAt = orologio;
    socket[0]!.readyState = SocketFinta.CLOSED;
    socket[0]!.onclose?.();
    expect(phase()).toBeNull();
    expect(describeConnection(connectionProgress.get(), droppedAt + OUTAGE_QUIET_MS)?.phase).toBe('reconnecting');

    // Retries under 10 s each must not keep pushing «offline» away.
    for (let i = 1; i <= 4; i++) {
      orologio += 3_000;
      fireTimersUpTo(2_000 * i);
      const s = socket[i];
      if (s) { s.readyState = SocketFinta.CLOSED; s.onclose?.(); }
    }
    const offlineTimer = [...timeout.values()].find((t) => t.ms === 10_000);
    expect(offlineTimer?.at, 'the offline timer is armed at the drop, not re-armed by each retry').toBe(droppedAt);
    offlineTimer!.fn();
    expect(phase()).toBe('offline');
    expect(connectionProgress.get().attempt).toBeGreaterThan(0);

    // Back: three steps, then nothing.
    scattaITimeout();
    const back = socket[socket.length - 1]!;
    back.apri();
    expect(describeConnection(connectionProgress.get(), Date.now())).toMatchObject({ phase: 'resync', step: 2 });
    back.consegna({ type: 'welcome', clientId: 'c2', serverVersion: '2.5.0' });
    expect(describeConnection(connectionProgress.get(), Date.now())).toMatchObject({ step: 3, serverUpdatedTo: '2.5.0' });
    back.consegna({ type: 'ui-state:init', data: {}, meta: {} });
    expect(phase()).toBeNull();
    h.unmount();
  });

  test('a restart notice names the outage', () => {
    const h = mount(React.createElement(Probe));
    socket[0]!.apri();
    socket[0]!.consegna({ type: 'server:restarting' });
    socket[0]!.readyState = SocketFinta.CLOSED;
    socket[0]!.onclose?.();
    orologio += OUTAGE_QUIET_MS;
    expect(phase()).toBe('serverRestarting');
    h.unmount();
  });

  test('a revoked device stops retrying and says so', () => {
    const h = mount(React.createElement(Probe));
    socket[0]!.apri();
    socket[0]!.readyState = SocketFinta.CLOSED;
    (socket[0]!.onclose as unknown as (e: { code: number }) => void)({ code: 4003 });
    expect(phase()).toBe('refused');
    scattaITimeout();
    expect(socket.length, 'no new socket after a revocation').toBe(1);
    h.unmount();
  });

  test('retry now dials at once and leaves «offline»', () => {
    const h = mount(React.createElement(Probe));
    socket[0]!.apri();
    socket[0]!.readyState = SocketFinta.CLOSED;
    socket[0]!.onclose?.();
    connectionProgress.offline();
    connectionProgress.retryNow();
    expect(socket.length).toBe(2);
    orologio += OUTAGE_QUIET_MS;
    expect(phase()).toBe('reconnecting');
    h.unmount();
  });
});
