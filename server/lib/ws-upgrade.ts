import type { Server } from "bun";
import type { WSData } from "../types";
import { type BackgroundHostKind, BACKGROUND_HOST_PARAM, NATIVE_EXECUTOR_PARAM, NATIVE_HOST_PARAM } from "../../shared/browser-ws-messages";
import { VOICE_BRIDGE_PATH } from "../services/voice-call/config";
import { inflatesFragmentsBadly } from "./ws-compression";
import { isDesktopShellOrigin } from "./auth-gate";
import { isViaTunnel } from "./tunnel";

/** How much of a `?client=` we keep: enough for a uuid, not enough to be a payload. */
const CLIENT_ID_MAX = 64;

/**
 * The pane's own name for itself, from `?client=`.
 *
 * The viewport arbiter needs to recognise a client that comes back on a new
 * socket (see client/src/lib/browserClientId.ts). It is not an identity and it
 * is never trusted as one: whoever reads it namespaces it under the
 * authenticated device. Kept to a safe alphabet so it can be put in a log line
 * or a map key without thinking about it twice.
 */
function paneClientId(params: URLSearchParams): string | null {
  const raw = params.get("client");
  if (!raw) return null;
  const clean = raw.slice(0, CLIENT_ID_MAX);
  return /^[A-Za-z0-9_-]+$/.test(clean) ? clean : null;
}

function backgroundHostKind(params: URLSearchParams): BackgroundHostKind | undefined {
  const kind = params.get(BACKGROUND_HOST_PARAM);
  return kind === "card" || kind === "filed" ? kind : undefined;
}

/** null means this is not a WebSocket route; undefined means upgraded. */
export function upgradeWebSocket(
  req: Request,
  pathname: string,
  server: Pick<Server<WSData>, "upgrade">,
  identity: { deviceId: string | null; principal: NonNullable<WSData["principal"]> | null } | null,
  remote: boolean,
): Response | null | undefined {
  let target: Partial<WSData>;
  if (pathname.startsWith("/ws/terminal/")) {
    target = { terminalId: pathname.slice("/ws/terminal/".length) };
  } else if (pathname.startsWith("/ws/browser/")) {
    const browserContextId = decodeURIComponent(pathname.slice("/ws/browser/".length));
    if (!browserContextId) return new Response("Missing contextId", { status: 400 });
    const params = new URL(req.url).searchParams;
    target = {
      browserContextId,
      clientId: paneClientId(params),
      expectsExecutor: params.get(NATIVE_EXECUTOR_PARAM) === "1",
      backgroundHost: backgroundHostKind(params),
      expectsNativeHost: params.get(NATIVE_HOST_PARAM) === "native",
      urlHint: params.get("url") ?? undefined,
    };
  } else if (pathname === VOICE_BRIDGE_PATH) {
    target = { voiceBridge: true };
  } else if (pathname === "/ws") {
    target = {};
  } else {
    return null;
  }
  const data: WSData = {
    id: crypto.randomUUID(), focusedTopicId: null, lastPong: Date.now(), openedAt: Date.now(), remote,
    desktopShell: !remote && !isViaTunnel(req) && isDesktopShellOrigin(req.headers.get("origin") ?? ""),
    webkitDeflate: inflatesFragmentsBadly(req.headers.get("user-agent")),
    deviceId: identity?.deviceId ?? null, principal: identity?.deviceId ? identity.principal : null, ...target,
  };
  if (server.upgrade(req, { data })) return undefined;
  return new Response("WebSocket upgrade failed", { status: 400 });
}
