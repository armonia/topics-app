/**
 * Protocollo bidirezionale di `/ws/browser/:contextId` — union discriminata,
 * UNA dichiarazione per i due lati del filo.
 *
 * Direzioni:
 *   - frame, agent_active, console, download, engine, webrtc_answer,
 *     render_mode, dom_event, focus_field, viewers:  server → client
 *   - input, take_control, resize, set_engine, set_stream, set_watching,
 *     set_render, webrtc_offer, focus_query: client → server
 *   - nav, webrtc_ice:         entrambe (richiesta da un lato, broadcast dall'altro)
 *
 * Fino al 29/07 questo schema esisteva DUE volte — `server/browser-ws-messages.ts`
 * e `client/src/types/browser-ws-messages.ts` — con in testa, su entrambi, un
 * "KEEP IN SYNC: quando aggiungi una variante modifica ENTRAMBI i file" e la
 * motivazione "TS6307 vieta l'import cross-progetto". Quella motivazione è
 * scaduta: `shared/` è inclusa da entrambi i progetti TS (vedi
 * `shared/ws-outbound.ts`). Aggiungere una variante ora si fa in un posto solo,
 * e non c'è più un secondo file che può restare indietro.
 *
 * Idioma `zod/mini` perché il modulo finisce nel bundle client, dove la variante
 * method-heavy pesa nel chunk d'ingresso: `z.optional(x)` sta per `x.optional()`,
 * `.safeParse` è identico.
 */
import { z } from 'zod/mini';
import { remoteFieldSchema } from './browser-keyboard-field';

const inputActionSchema = z.enum(['click', 'type', 'scroll', 'mousemove', 'keypress']);
const inputButtonSchema = z.enum(['left', 'right', 'middle']);

/**
 * Where a mirror laid out at its own size keeps its place (BROWSER-DOM-LAYOUT-03):
 * the element at the reading line of what scrolled (`id`, by rrweb id) and the
 * point of it there (`fx`, `fy`, 0 to 1 across its box), where that line is in
 * the visible box (`lx`, `ly`), and how far through its scroll range it was
 * (`rx`, `ry`), for a side where that element has no box.
 */
const scrollAnchorSchema = z.object({
  id: z.optional(z.number()),
  fx: z.optional(z.number()),
  fy: z.optional(z.number()),
  lx: z.number(),
  ly: z.number(),
  rx: z.number(),
  ry: z.number(),
  /** What scrolled is the page's main column, not a strip or a side panel (lib/mirrorLayout). */
  main: z.optional(z.boolean()),
});

export const inputPayloadSchema = z.object({
  x: z.optional(z.number()),
  y: z.optional(z.number()),
  text: z.optional(z.string()),
  key: z.optional(z.string()),
  deltaX: z.optional(z.number()),
  deltaY: z.optional(z.number()),
  button: z.optional(inputButtonSchema),
  // The rrweb id of what the viewer's mirror acted on: what a scroll scrolled,
  // what a tap landed on.
  node: z.optional(z.number()),
  // Where the mirror put what it scrolled, so the page lands on the same pixel.
  scrollTop: z.optional(z.number()),
  scrollLeft: z.optional(z.number()),
  // Orders scroll relays so a late echo cannot overwrite a newer mirror place.
  scrollSeq: z.optional(z.number()),
  // Which device sent it: an echo of another viewer's relay is not ordered against this one's.
  scrollFrom: z.optional(z.string().check(z.maxLength(64))),
  // Where inside the tapped element's box, 0 to 1: a page laid out at another
  // size has that element somewhere else (BROWSER-DOM-LAYOUT-02).
  fx: z.optional(z.number()),
  fy: z.optional(z.number()),
  // What a wheel or a finger was over in the mirror, for the same reason.
  target: z.optional(z.number()),
  // Where a mirror laid out at its own size put what it scrolled.
  anchor: z.optional(scrollAnchorSchema),
});

export type BrowserInputPayload = z.infer<typeof inputPayloadSchema>;
export type ScrollAnchor = z.infer<typeof scrollAnchorSchema>;

const frameMetadataSchema = z.object({
  timestamp: z.number(),
  pageScaleFactor: z.optional(z.number()),
  deviceWidth: z.optional(z.number()),
  deviceHeight: z.optional(z.number()),
});

const frameMessageSchema = z.object({
  type: z.literal('frame'),
  data: z.string(),
  metadata: frameMetadataSchema,
});

const inputMessageSchema = z.object({
  type: z.literal('input'),
  action: inputActionSchema,
  payload: inputPayloadSchema,
});

const navMessageSchema = z.object({
  type: z.literal('nav'),
  url: z.string(),
  // 'error' (server -> client): goto/launch failed; `error` carries the short
  // reason the panel renders with Retry (BRW-REL-02). Mirrors server schema.
  // 'history' (server -> client): the main frame moved without a load (a
  // same-document navigation) or only the session history changed; carries
  // the url and the two flags below, and nothing about loading.
  // 'loading' (server -> client): the page is on its way to `url`, for every
  // viewer and for one that opens in the middle (server/browser-nav-flight.ts),
  // `elapsedMs` since it set off. Without it a pane whose page never answered
  // had nothing to say but "starting the shared session".
  phase: z.enum(['request', 'response', 'error', 'history', 'loading']),
  error: z.optional(z.string()),
  elapsedMs: z.optional(z.number()),
  // Whether the server page's session history has an entry behind / ahead of
  // the current one (CDP Page.getNavigationHistory). Absent = unknown: an
  // older server, or a read that failed. The pane then keeps what it had,
  // and a pane that never heard them keeps both arrows enabled.
  canGoBack: z.optional(z.boolean()),
  canGoForward: z.optional(z.boolean()),
});

const agentActiveMessageSchema = z.object({
  type: z.literal('agent_active'),
  active: z.boolean(),
  /** What the agent is doing (e.g. "Clicca", "Naviga su example.com"). active=true only. */
  action: z.optional(z.string()),
});

const consoleMessageSchema = z.object({
  type: z.literal('console'),
  level: z.enum(['log', 'warn', 'error']),
  text: z.string(),
  /** The page the line was logged on: the pane drops a row when it lands on
   *  another document. Optional: an older server does not send it. */
  pageUrl: z.optional(z.string()),
});

const takeControlMessageSchema = z.object({
  type: z.literal('take_control'),
});

/** Client -> server: real pane size (CSS px) + devicePixelRatio. See the
 *  canonical server schema for the deviceScaleFactor immutability note. */
const resizeMessageSchema = z.object({
  type: z.literal('resize'),
  // Vincoli veri, non decorativi: una `width` a 0 o frazionaria arriva fino a
  // CDP e rompe il viewport. Erano solo lato server — lo specchio del client
  // accettava `-1` e lo spediva comunque.
  width: z.int().check(z.positive()),
  height: z.int().check(z.positive()),
  deviceScaleFactor: z.optional(z.number().check(z.minimum(1), z.maximum(3))),
  // "This size comes with an input of mine". Whoever uses the page owns its
  // viewport (TOPIC-BROWSER-05), so in a shared session the server drops the
  // `resize` of a client that is only watching. The flag is needed because
  // input also travels on the WebRTC DataChannel, which the server never sees:
  // without it a phone that scrolls would stay a spectator forever.
  driving: z.optional(z.boolean()),
  // How this pane shows a page the Mac hosts. 'own': its mirror is laid out at
  // this size and the Mac keeps its own (BROWSER-DOM-LAYOUT-01). 'page': the
  // Mac's page takes this size while this pane uses it (TOPIC-BROWSER-05), as
  // for a client that predates the field.
  layout: z.optional(z.enum(['own', 'page'])),
});

/** Server -> client: a headless-page download saved under our origin. */
const downloadMessageSchema = z.object({
  type: z.literal('download'),
  filename: z.string(),
  href: z.string(),
  size: z.optional(z.number()),
  state: z.enum(['started', 'completed', 'failed']),
});

/** Client -> server: request this pane run on a different engine (native ↔
 *  chromium). A server without a Chromium on the machine answers `engine: native`. */
const setEngineMessageSchema = z.object({
  type: z.literal('set_engine'),
  engine: z.enum(['native', 'chromium']),
});

/** Server -> client: the engine this pane now runs on (+ extension count for the
 *  toolbar badge). Mirrors the canonical server schema. */
const engineMessageSchema = z.object({
  type: z.literal('engine'),
  engine: z.enum(['native', 'chromium']),
  extensions: z.optional(z.int().check(z.nonnegative())),
});

/** Client -> server (task 052f53ef): pause/resume this viewer's screencast while
 *  the WS stays open (sent when the pane switches to/from native iframe mode). */
const setStreamMessageSchema = z.object({
  type: z.literal('set_stream'),
  active: z.boolean(),
});

/** Client -> server: is this viewer's pane ON SCREEN?
 *
 *  Deliberately NOT `set_stream`. That one is about the pixel transport, and a
 *  pane pauses the screencast for reasons that have nothing to do with looking
 *  away: WebRTC took over the pixels (the DEFAULT transport), DOM co-browse is
 *  carrying the page, a native <iframe> is showing it. Using it as "is anyone
 *  watching" made a phone streaming over WebRTC invisible to the cross-device
 *  viewer count — so the Mac's 'auto' pane never joined the shared session.
 *
 *  This frame carries only that one fact, and it is what
 *  `GET /api/browsers/:id/viewers` counts. Absent ⇒ watching (a viewer that
 *  never sends it — an older client — keeps the pre-frame behaviour). */
const setWatchingMessageSchema = z.object({
  type: z.literal('set_watching'),
  active: z.boolean(),
});

/** The native host controls whether its page is visible and interactive remotely. */
const setNativeHostSharingMessageSchema = z.object({
  type: z.literal('set_native_host_sharing'),
  active: z.boolean(),
});

/**
 * Server -> client: how many shared-session viewers this context has NOW.
 *
 * The same number `GET /api/browsers/:id/viewers` returns, pushed to every
 * socket of the context whenever it changes (join, leave, `set_watching`,
 * `register_native_executor`, heartbeat reap) and once to a socket that just
 * opened. It exists because the auto-share decision used to POLL that route
 * every 2s per pane: measured on the live log, 44% of all API requests for a
 * value that only moves on those events. The poll survives as a 30s safety
 * net for a pane whose socket is down (`useSharedViewerCount`).
 */
const viewersMessageSchema = z.object({
  type: z.literal('viewers'),
  count: z.int().check(z.nonnegative()),
});

/** Server -> the native pane hosting the mirror: delivery and relay health. */
const nativeHostStatusMessageSchema = z.object({
  type: z.literal('native_host_status'),
  sharing: z.boolean(),
  devices: z.int().check(z.nonnegative()),
  kbps: z.number().check(z.nonnegative()),
  delayMs: z.number().check(z.nonnegative()),
  error: z.optional(z.string()),
});

/** Server -> viewers: the host has paused or resumed the page mirror. */
const hostShareStateMessageSchema = z.object({
  type: z.literal('host_share_state'),
  sharing: z.boolean(),
});

/**
 * Server -> client: "you own the viewport now, tell me your size".
 *
 * Sent to the device that inherits the viewport when the driver of a shared
 * context disconnects. Without it the page keeps the size of whoever left: the
 * heir's pane sent its own size when it opened and deduplicates it from then
 * on, so it has nothing left to say unless it is asked.
 */
const viewportRequestMessageSchema = z.object({
  type: z.literal('viewport_request'),
});

/** Client -> server (T1 DOM co-browse): how this pane renders — 'video' (JPEG/
 *  WebRTC pixels, default) or 'dom' (rrweb DOM stream, reconstructed natively).
 *  Paired with set_stream:false to pause the screencast while in DOM mode. */
const setRenderMessageSchema = z.object({
  type: z.literal('set_render'),
  mode: z.enum(['video', 'dom']),
});

/** Server -> client: the render mode now in effect (ack, or forced 'video'
 *  fallback when DOM mode is unsupported for this context). Mirrors server schema. */
const renderModeMessageSchema = z.object({
  type: z.literal('render_mode'),
  mode: z.enum(['video', 'dom']),
  // 'native': the Mac's own pane hosts this context and the mirror is ITS page
  // (server/lib/native-dom-host.ts). The viewer then mirrors it even where it
  // would frame the url itself: an <iframe> would be a second, separate page.
  // Absent: the server's Chromium is the source.
  host: z.optional(z.literal('native')),
  // The page was rebuilt under the viewer: a video peer is on the dead one.
  restart: z.optional(z.boolean()),
});

const hostAwayMessageSchema = z.object({ type: z.literal('host_away') });
const hostPingMessageSchema = z.object({ type: z.literal('host_ping') });
const hostPongMessageSchema = z.object({ type: z.literal('host_pong') });

/** Server -> client (T1 DOM co-browse): one opaque rrweb event fed straight to
 *  the pane's Replayer (NOT deep-validated — rrweb owns its event shape). */
const domEventMessageSchema = z.object({
  type: z.literal('dom_event'),
  event: z.unknown(),
});

const domEventChunkMessageSchema = z.object({
  type: z.literal('dom_event_chunk'),
  id: z.string(),
  index: z.number(),
  total: z.number(),
  data: z.string(),
});

/**
 * Server -> client: che campo ha preso il fuoco nella pagina remota dopo
 * l'ultimo click di QUESTO spettatore.
 *
 * Sul ramo video non c'è nessun mirror da interrogare: il pane vede pixel, e
 * senza questa risposta la tastiera del telefono può solo essere quella
 * generica. Dopo il click relayato il server legge `document.activeElement` e
 * ne manda gli attributi; il client li applica al proprio campo di cattura, che
 * è quello che decide la tastiera che iOS apre.
 *
 * `field` assente = nessun campo scrivibile a fuoco (hai toccato un bottone, un
 * link, il vuoto): il client toglie il fuoco e la tastiera rientra.
 *
 * Va SOLO al socket che ha mandato il click. In una sessione condivisa gli
 * altri spettatori non hanno toccato niente, e far salire una tastiera sul
 * telefono di qualcun altro sarebbe un difetto, non una funzione.
 */
const focusFieldMessageSchema = z.object({
  type: z.literal('focus_field'),
  field: z.optional(remoteFieldSchema),
});

/**
 * Client -> server: «chi ha il fuoco adesso?». Stessa risposta di un click
 * relayato (`focus_field`, solo a chi chiede), chiesta a voce.
 *
 * Esiste perché il click ha cambiato strada. Da quando l'input del ramo video
 * viaggia sul DataChannel della PeerConnection, va dal pane al sidecar a CDP e
 * il server non lo vede passare: la lettura del campo, che era agganciata al
 * click sul WS, non partiva più e dal telefono tornava su la tastiera generica.
 *
 * Il click resta dov'è, sul canale veloce. Qui viaggia solo la domanda sulla
 * tastiera, che il round trip col server lo pagava già prima e non è nel
 * percorso che il punto 6 voleva accorciare.
 */
const focusQueryMessageSchema = z.object({
  type: z.literal('focus_query'),
});

/** Client -> server (webrtc shared-session transport): viewer SDP offer. */
const webrtcOfferMessageSchema = z.object({
  type: z.literal('webrtc_offer'),
  sdp: z.string(),
  stream: z.optional(z.string()),
});

/** Server -> client: sidecar SDP answer for a prior webrtc_offer. */
const webrtcAnswerMessageSchema = z.object({
  type: z.literal('webrtc_answer'),
  sdp: z.string(),
  stream: z.optional(z.string()),
});

/** Both directions: a trickle ICE candidate (belt-and-suspenders on LAN). */
const webrtcIceMessageSchema = z.object({
  type: z.literal('webrtc_ice'),
  candidate: z.string(),
  sdpMid: z.optional(z.nullable(z.string())),
  sdpMLineIndex: z.optional(z.nullable(z.number())),
  stream: z.optional(z.string()),
});

export const browserWsMessageSchema = z.discriminatedUnion('type', [
  frameMessageSchema,
  inputMessageSchema,
  navMessageSchema,
  agentActiveMessageSchema,
  consoleMessageSchema,
  takeControlMessageSchema,
  resizeMessageSchema,
  downloadMessageSchema,
  setEngineMessageSchema,
  engineMessageSchema,
  setStreamMessageSchema,
  setWatchingMessageSchema,
  setNativeHostSharingMessageSchema,
  viewersMessageSchema,
  nativeHostStatusMessageSchema,
  hostShareStateMessageSchema,
  viewportRequestMessageSchema,
  setRenderMessageSchema,
  renderModeMessageSchema,
  hostAwayMessageSchema,
  hostPingMessageSchema,
  hostPongMessageSchema,
  domEventMessageSchema,
  domEventChunkMessageSchema,
  focusFieldMessageSchema,
  focusQueryMessageSchema,
  webrtcOfferMessageSchema,
  webrtcAnswerMessageSchema,
  webrtcIceMessageSchema,
]);

export type BrowserWsMessage = z.infer<typeof browserWsMessageSchema>;

export type ParseResult =
  | { ok: true; data: BrowserWsMessage }
  | { ok: false; error: string };

/**
 * Validate and parse a value as a BrowserWsMessage. Use this at every WS
 * receive boundary instead of `as BrowserWsMessage` unsafe casts.
 */
export function parseBrowserWsMessage(value: unknown): ParseResult {
  const result = browserWsMessageSchema.safeParse(value);
  if (result.success) return { ok: true, data: result.data };
  const error = result.error.issues
    .map((iss) => `${iss.path.length ? iss.path.join('.') : '<root>'}: ${iss.message}`)
    .join('; ');
  return { ok: false, error };
}

/** Serializza e spedisce: va bene sia sul ServerWebSocket di Bun sia sul WebSocket del browser. */
export function sendBrowserWsMessage<T extends { send: (data: string) => void }>(
  ws: T,
  msg: BrowserWsMessage,
): void {
  ws.send(JSON.stringify(msg));
}

/**
 * `/ws/browser/:contextId?executor=1`: the socket says, at open, that it is a
 * native pane's executor and will send `register_native_executor`. Until the
 * server handles that frame the pane is not attached for `open_browser_pane`:
 * a navigation sent in between would drive a headless context, not the pane.
 */
export const NATIVE_EXECUTOR_PARAM = 'executor';
/** An executor with no surface behind it: a real pane takes over from it. */
export const BACKGROUND_HOST_PARAM = 'background';
/**
 * What it hosts. `card`: a card's tab nobody mounted, so not an attached pane.
 * `filed`: a page kept in its chat's window, which counts as one.
 */
export type BackgroundHostKind = 'card' | 'filed';

/** Viewer remembers that this context was hosted before the server restarted. */
export const NATIVE_HOST_PARAM = 'host';
