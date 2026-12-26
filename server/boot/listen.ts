/**
 * Bind the listeners (main, tunnel, model proxy, external proxy).
 */
import { getAccessToken, recoverAfter401 } from "../providers/native/auth";
import { getPrimaryRole } from "../lib/primary-role";
import { createModelProxyListener, modelProxyPort } from "../services/model-proxy";
import { bootExternalProxy, externalProxyPort } from "../services/external-proxy";
import { existsSync } from "fs";
import { dirname } from "path";
import type { Server } from "bun";
import type { WSData } from "../types";
import { topicsHome, listenWithSquatterFallback, PortTakenError, daemonStateFile } from "../services/daemon-state";
import { setLocalFileServing } from "../browser-local-file-url";
import { markViaTunnel, tunnelPort, httpTunnelPort } from "../lib/tunnel";
import { answerFrontHub } from "../lib/front-hub";
import { answerFrontPublish, askedByFront } from "../lib/front-channel";
import { adoptFrontCaller, answerFrontGate, answerFrontPing, closeChannel, frontPublicPort, openChannel, type FrontGateInfo } from "../lib/front-channel";
import { rustFrontBinary, rustFrontEnabled, rustGateEnabled, setRustFrontState, startRustFront } from "../lib/rust-front";
import { nodeStateHeaders, stampNodeState } from "../lib/primary-boot-hold";
import { compressJson } from "../lib/compress-json";
import { PERSON_SIGNATURE_HEADER, rememberRequestBody } from "../lib/person-signature";
import { PASSKEY_HEADER } from "../lib/person-passkey";
import type { createFrontDoor } from "../routes/front-door";
import type { AfterFront } from "./scope";
import { late } from "./late";

/** The fetch handler of the front door, the one every listener ends up calling. */
type ApiFetch = ReturnType<typeof createFrontDoor>["fetch"];

/** What the response wrappers need from the boot scope, injected so a test can build them. */
export interface ApiFetchDeps {
  /** Is there a network between us and the peer? See `isRemotePeer` in server/boot/http.ts. */
  isRemotePeer: (req: Request, srv: Server<WSData>) => boolean;
  logRequest: (method: string, pathname: string, status: number, t0: number) => void;
  requestIdentity?: (req: Request) => { deviceId: string | null } | null;
}

/**
 * JSON responses leave compressed toward whoever is NOT local.
 *
 * The real handler is left alone: it is wrapped once, here, where every response
 * of every listener goes through. The reasoning for the rule, and for why
 * loopback stays raw, lives in `server/lib/compress-json.ts`. In short:
 * `/api/history` for a working topic weighs 5.17 MB and 1.39 MB compressed, but
 * the 60 ms of CPU that buys only buys a second and a half when there is a
 * network in between.
 */
function withJsonCompression(handler: ApiFetch, deps: ApiFetchDeps): ApiFetch {
  return async function (this: unknown, req, srv) {
    const res = await handler.call(this as never, req, srv);
    // `undefined` means the WebSocket upgrade succeeded: there is no HTTP
    // response to compress.
    if (!res) return res;
    return compressJson(req, res, deps.isRemotePeer(req, srv));
  } as ApiFetch;
}

/**
 * One line per completed `/api/*` request: timestamp, status, duration.
 *
 * Before this the log had a start line for every API request (`[HTTP] -> GET
 * /x`, no time, no outcome) and a completion line ONLY for 404s: under load you
 * could not tell which route was slow or whether a request ever finished, and
 * the file was mostly the 2s viewer poll. The outcome is what a log is for, so
 * the start line is gone and the completion line is here, outside every
 * handler, where every response of both listeners passes. `logRequest`
 * (server/utils.ts, server/lib/http-log.ts) owns the format and keeps the
 * chatty routes quiet unless they fail or are slow.
 *
 * `undefined` is a WebSocket upgrade: no response, nothing to log.
 */
function withHttpLog(handler: ApiFetch, deps: ApiFetchDeps): ApiFetch {
  return async function (this: unknown, req, srv) {
    const t0 = Date.now();
    const res = await handler.call(this as never, req, srv);
    if (res) {
      const pathname = new URL(req.url).pathname;
      if (pathname.startsWith("/api/")) deps.logRequest(req.method, pathname, res.status, t0);
    }
    return res;
  } as ApiFetch;
}

/**
 * Every `/api/nodes/*` answer to an authenticated device carries the epoch this
 * server knows and the primary it recognizes (`nodeStateHeaders`, track T9),
 * a 403 or a 404 included: that is how a primary back from being away learns
 * its nodes still follow it. Stamped here, once, so no route can forget it;
 * every port reaches this wrapper only after `rejectStale` let the call
 * through, so a stale caller never gets them. An anonymous caller gets
 * nothing: the primary's machine id is not for whoever knocks.
 */
function withNodeState(handler: ApiFetch, deps: ApiFetchDeps): ApiFetch {
  return async function (this: unknown, req, srv) {
    const res = await handler.call(this as never, req, srv);
    if (!res || !new URL(req.url).pathname.startsWith("/api/nodes/")) return res;
    if (!deps.requestIdentity?.(req)?.deviceId) return res;
    return stampNodeState(res, nodeStateHeaders());
  } as ApiFetch;
}

/**
 * A request that carries the person's signature has its body hashed BEFORE any route reads it: the
 * signature covers the body, and a route that reads first could no longer be checked. Unsigned
 * requests (almost all of them) pay nothing.
 */
function withPersonBody(handler: ApiFetch): ApiFetch {
  return async function (this: unknown, req, srv) {
    if (req.headers.has(PERSON_SIGNATURE_HEADER) || req.headers.has(PASSKEY_HEADER)) await rememberRequestBody(req);
    return handler.call(this as never, req, srv);
  } as ApiFetch;
}

/**
 * The handler every listener calls: the front door wrapped, once, by what has to
 * happen to EVERY response. Exported so a test can go through the real
 * composition instead of a copy of it.
 */
export function composeApiFetch(handler: ApiFetch, deps: ApiFetchDeps): ApiFetch {
  return withPersonBody(withNodeState(withHttpLog(withJsonCompression(handler, deps), deps), deps));
}

export async function bootListen(scope: AfterFront) {
  const { PORT, PUBLIC_DIR, ctx, isRemotePeer, logRequest, opzioniServer, rootDir, tlsCert, useTls } = scope;
  const fetchCompresso = composeApiFetch(opzioniServer.fetch, {
    isRemotePeer,
    logRequest,
    requestIdentity: (req) => ctx.requestIdentity?.(req) ?? null,
  });

  const frontSetting = () => (ctx.db.query("SELECT value FROM ui_state WHERE key = ?").get("settings") as { value?: string } | null)?.value;
  const frontGateInfo = (): FrontGateInfo => ({
    enabled: rustGateEnabled(process.env, frontSetting()),
    db: ctx.db.filename,
    stateFile: daemonStateFile(),
    authOff: process.env.TOPICS_AUTH_OFF === "1",
    allowedOrigins: process.env.TOPICS_ALLOWED_ORIGINS ?? "",
  });

  /**
   * A replaced primary is refused BEFORE authentication on the main port too, as
   * on the tunnel ports below. After a claim (track T9) this server runs on the
   * DB of the primary it replaced, where the device that primary calls with does
   * not exist: authenticating first would answer 401, and the old primary would
   * never learn it was replaced. `rejectStale` reads one header and changes
   * nothing, and only a primary sends that header.
   */
  const fetchMain = async function (this: unknown, req: Request, srv: Server<WSData>) {
    const ping = answerFrontPing(req) ?? answerFrontGate(req, frontGateInfo)
      ?? answerFrontPublish(req, (frame) => ctx.broadcastToAll(frame as Parameters<typeof ctx.broadcastToAll>[0]));
    if (ping) return ping;
    const hub = answerFrontHub(req, askedByFront(req, "/__front/hub"), srv as never);
    if (hub) return hub.response;
    adoptFrontCaller(req);
    const stale = getPrimaryRole()?.rejectStale(req);
    if (stale) return stale;
    return fetchCompresso.call(this as never, req, srv);
  } as typeof fetchCompresso;


  // ─── Bind, then ask who is there ────────────────────────────────────────────
  // The bind is the question: the kernel answers EADDRINUSE or it does not. Only
  // then does the probe run, and only a CONFIRMED foreign process moves us to an
  // ephemeral port; Topics on the other end, or an answer nobody could read,
  // stops the boot instead of opening a second universe on another port.
  // See `listenWithSquatterFallback` in server/services/daemon-state.ts.
  let server: Server<WSData>;
  /** The port clients call: `server.port` except behind a Rust front. */
  let publicPort: number;

  const bindPublic = async (wanted: number = PORT): Promise<Server<WSData>> => {
    try {
      const attempt = await listenWithSquatterFallback(
        wanted,
        (port) => Bun.serve<WSData>({ ...opzioniServer, port, fetch: fetchMain }),
      );
      if (attempt.movedToEphemeral) {
        const holder = attempt.probed?.stato === "estraneo"
          ? `pid ${attempt.probed.pid ?? "?"}${attempt.probed.comando ? ` (${attempt.probed.comando})` : ""}`
          : "a foreign process";
        console.warn(
          `[Daemon] port ${wanted} is held by ${holder}: listening on ${attempt.listener.port} instead. ` +
          `The state file records the real port so the desktop can find us.`
        );
      }
      return attempt.listener;
    } catch (err) {
      if (err instanceof PortTakenError) {
        console.error(`[Daemon] ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  };

  // Behind a front the hop is loopback and plain: TLS ends at the front.
  const bindPrivate = (port: number): Server<WSData> =>
    Bun.serve<WSData>({ ...opzioniServer, port, hostname: "127.0.0.1", tls: undefined, fetch: fetchMain });

  /** A tunnel door: the same handler, with what enters it marked as not local. */
  const bindTunnel = (port: number, plain: boolean): Server<WSData> =>
    Bun.serve<WSData>({
      ...opzioniServer,
      port,
      hostname: "127.0.0.1",
      ...(plain ? { tls: undefined } : {}),
      fetch(req: Request, srv: Server<WSData>) {
        const stale = getPrimaryRole()?.rejectStale(req);
        if (stale) return stale;
        markViaTunnel(req);
        // `.call(srv, …)`: the handler declares `this: Server`. The wrapped one, so
        // that who enters here, remote by definition, gets compression too.
        return fetchCompresso.call(srv, req, srv);
      },
    });

  // The front is gone for good: Bun opens every door the front was holding.
  const takeDoorsBack = async () => {
    setRustFrontState("failed");
    closeChannel();
    late.rescueListeners.push(await bindPublic(publicPort));
    const tunnel = tunnelPort(process.env);
    if (tunnel) late.rescueListeners.push(bindTunnel(tunnel, false));
    const tunnelHttp = httpTunnelPort(process.env);
    if (tunnelHttp) late.rescueListeners.push(bindTunnel(tunnelHttp, true));
  };

  const frontedAt = frontPublicPort();
  // The front this process starts itself, when the setting asks for it.
  let ownFront: { port: number; stop: () => void } | null = null;
  let behindOwnFront: Server<WSData> | null = null;
  if (frontedAt === null && rustFrontEnabled(process.env, frontSetting())) {
    const binary = rustFrontBinary(process.env, rootDir);
    if (!binary) {
      setRustFrontState("not-built");
      console.warn("[front] the Rust front is switched on but not built: Bun serves alone");
    } else {
      const behind = bindPrivate(0);
      ownFront = await startRustFront({
        binary,
        env: {
          ...process.env,
          TOPICS_FRONT_UPSTREAM_PORT: String(behind.port),
          TOPICS_FRONT_SECRET: openChannel(),
          TOPICS_FRONT_ROOT: rootDir,
          TOPICS_PUBLIC_DIR: PUBLIC_DIR,
          PORT: String(PORT),
          BUN_PORT: String(PORT),
          ...(useTls ? { TOPICS_TLS_DIR: dirname(tlsCert) } : { NO_TLS: "1" }),
        },
        onGiveUp: () => { takeDoorsBack().catch((err) => console.error(`[front] Bun could not take every port back: ${err instanceof Error ? err.message : String(err)}`)); },
      });
      if (ownFront) behindOwnFront = behind;
      else {
        console.warn("[front] the Rust front did not start: Bun serves alone");
        setRustFrontState("failed");
        closeChannel();
        behind.stop(true);
      }
    }
  }

  if (frontedAt !== null) {
    server = bindPrivate(PORT);
    publicPort = frontedAt;
  } else if (ownFront && behindOwnFront) {
    server = behindOwnFront;
    publicPort = ownFront.port;
  } else {
    server = await bindPublic();
    publicPort = server.port ?? PORT;
  }
  const fronted = frontedAt !== null || ownFront !== null;
  if (fronted) setRustFrontState("up");


  // THE REAL PORT IS THE ONE THE CHILDREN MUST USE. `PORT` in the environment is
  // what the MCP child (server/providers/claude-code.ts) and the hooks build
  // their base URL from; if we moved, that value now points at the squatter.
  // Overwrite it BEFORE anything spawns.
  process.env.PORT = String(publicPort);
  if (fronted && process.env.BUN_PORT) process.env.BUN_PORT = String(publicPort);


  // Da qui in poi un file locale si può MOSTRARE senza che nessuno navighi su
  // `file://`: l'agente chiede il file, la pane va su `/api/media` di questo
  // server (browser-local-file-url.ts). Cablato DOPO Bun.serve perché la porta va
  // chiesta al server — con `PORT=0` quella in configurazione non esiste, e un
  // URL con la porta sbagliata sarebbe di nuovo una pane bianca, solo più
  // difficile da capire. Il permesso non è nuovo: è quello di `/api/media`.
  // Senza una porta vera non si cabla niente: meglio il rifiuto di prima che un
  // URL con la porta sbagliata, che sarebbe di nuovo una pane bianca.
  if (typeof publicPort === "number") {
    setLocalFileServing({
      isPathAllowed: (p: string) => ctx.isPathAllowed(p),
      resolveProjectPath: (p: string) => ctx.resolveProjectPath(p),
      exists: (p: string) => existsSync(p),
      // Lo schema segue `useTls`: qui il server è in TLS, e un `http://` verso
      // 3333 non risponde affatto (ERR_EMPTY_RESPONSE, cioè pane bianca).
      origin: `${useTls ? "https" : "http"}://127.0.0.1:${publicPort}`,
    });
  }


  /**
   * L'ascoltatore del TUNNEL, se configurato.
   *
   * Legato a `127.0.0.1` perché il tunnel gira su questa macchina: non aggiunge
   * superficie di rete, aggiunge una PORTA con meno fiducia. Ciò che arriva qui
   * non è locale per definizione — anche se il peer è loopback — e questo chiude
   * il rovesciamento per cui un tunnel farebbe entrare Internet come proprietario.
   *
   * Il gestore è lo stesso: si marca la richiesta e si passa la palla, senza un
   * secondo percorso da tenere allineato.
   */
  const portaTunnel = tunnelPort(process.env);

  // Behind a front the two tunnel doors are the front's: it marks what entered them.
  const serverTunnel = portaTunnel && !fronted ? bindTunnel(portaTunnel, false) : null;

  if (serverTunnel) {
    console.log(`[Tunnel] porta dedicata su 127.0.0.1:${portaTunnel} — chi entra da qui NON e' locale`);
  }


  // The PLAINTEXT twin (see `httpTunnelPort`): a proxy forwarding from an http
  // origin must speak http on the last hop too, or the server believes the
  // scheme is https and signs the session cookie `Secure`, which the browser
  // drops on that origin, so the session is never stored.
  const portaTunnelHttp = httpTunnelPort(process.env);

  const serverTunnelHttp = portaTunnelHttp && !fronted ? bindTunnel(portaTunnelHttp, true) : null;

  if (serverTunnelHttp) {
    console.log(`[Tunnel] porta in chiaro su 127.0.0.1:${portaTunnelHttp} — chi entra da qui NON e' locale`); // allow-italian: log line, same language as its TLS twin above
  }


  // The model proxy for paired nodes: a listener of its own on loopback that
  // serves only POST /v1/messages[/count_tokens] with a per-machine token. It is
  // NEVER the main port: the node's reverse ssh tunnel lands on loopback, and on
  // the main port loopback means owner.
  const portaModelProxy = modelProxyPort(process.env);

  const serverModelProxy = portaModelProxy
    ? createModelProxyListener(portaModelProxy, {
        stateDir: ctx.STATE_DIR,
        machineExists: (machineId) => ctx.machineStore.get(machineId) !== null,
        getAccessToken,
        recoverAfter401,
        rejectStale: (req) => getPrimaryRole()?.rejectStale(req) ?? null,
      })
    : null;

  if (serverModelProxy) {
    console.log(`[ModelProxy] listening on 127.0.0.1:${portaModelProxy} (Messages API only, per-machine token)`);
  }


  // The proxy for Claude Code sessions opened OUTSIDE Topics (the Claude desktop
  // app, relaunched with HTTPS_PROXY + NODE_EXTRA_CA_CERTS): their Messages calls
  // go through the account engine instead of straight to Anthropic. Off unless
  // TOPICS_EXTERNAL_PROXY_PORT is set; loopback only, on a port of its own. The
  // state file `<topics home>/external-proxy.json` (next to daemon-state.json) tells
  // `claude-account` where it is and where the CA is. The CA key lives in the Topics
  // home, never in STATE_DIR (the checkout root in production). See docs/ENV.md.
  const portaExternalProxy = externalProxyPort(process.env);
  if (portaExternalProxy) {
    // Not awaited: a port still held by the previous process is retried for a few
    // seconds, and the rest of the boot must not wait for it.
    void bootExternalProxy({
      homeDir: topicsHome(),
      port: portaExternalProxy,
      log: (event, fields) => console.log(`[ExternalProxy] ${event}${fields ? " " + Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ") : ""}`),
    }).then((proxy) => {
      if (late.externalProxyStopped) { void proxy.close(); return; }
      late.externalProxy = proxy;
      console.log(`[ExternalProxy] listening on 127.0.0.1:${proxy.port} (CONNECT proxy, ${proxy.intercepting ? "api.anthropic.com terminated with the local CA" : "tunnel only, no trusted CA"})`);
    }).catch((err) => {
      // A proxy that does not start must not take the server down with it.
      console.error(`[ExternalProxy] not started: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  return { portaTunnel, publicPort, server, serverTunnel, serverTunnelHttp };
}
