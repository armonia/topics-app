/**
 * A Topics link clicked in the browser of the machine where the desktop app is
 * running opens in the app (OSLINK-02). The server is the one that knows both
 * facts: the shell's socket is connected here, and the request comes from this
 * machine. A `topics://` navigation from the page would instead prompt the
 * person, fail loudly without the app and LAUNCH a closed one.
 */
import os from "node:os";
import type { ServerWebSocket } from "bun";
import type { WSData } from "../types";
import { FROM_TOPICS_META } from "../../shared/desktop-handoff";
import { buildTabPath, parseTabRef } from "../../shared/tab-link";
import { isLoopbackAddress } from "./auth-gate";

const BUNDLE_ID = "io.armonia.topics.tauri";
/** Shorter than the page's own wait (2.5 s, `askDesktopApp`): past it the page has already booted in the browser. */
const ACTIVATE_TIMEOUT_MS = 2_000;

/** Who may frame the app: its own pages, and the desktop shell (`tauri:` on macOS, `tauri.localhost` elsewhere). */
const FRAME_ANCESTORS = "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost";

/**
 * The app shell as sent to one navigation: no foreign page may frame it, and a
 * navigation that started on a Topics page is stamped so it stays in the browser.
 * `rev` is the bundle the page is made of: by it the service worker knows, without
 * reading the page, whether its offline copy is still the current one (SWCACHE-01).
 */
export function appShellResponse(req: Request, html: string, rev: string): Response {
  const inside = req.headers.get("sec-fetch-site") === "same-origin";
  return new Response(inside ? html.replace("<head>", `<head><meta name="${FROM_TOPICS_META}">`) : html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": FRAME_ANCESTORS,
      ...(rev && { "X-Bundle-Rev": rev }),
    },
  });
}

/** Loopback, or an address one of this machine's interfaces holds (a LAN or tailnet name of itself). */
export function isThisMachine(
  address: string | null,
  own: () => string[] = () => Object.values(os.networkInterfaces()).flatMap((l) => (l ?? []).map((a) => a.address)),
): boolean {
  if (!address) return false;
  if (isLoopbackAddress(address)) return true;
  const bare = address.replace(/^::ffff:/i, "").split("%")[0];
  return own().some((a) => a.split("%")[0] === bare);
}

/** Brings the running app to the front. `false` where there is no app to bring. */
export async function activateDesktopApp(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    return (await Bun.spawn(["open", "-b", BUNDLE_ID], { stdout: "ignore", stderr: "ignore", timeout: ACTIVATE_TIMEOUT_MS }).exited) === 0;
  } catch {
    return false;
  }
}

export interface DesktopHandoffDeps {
  fromThisMachine: boolean;
  sockets: Iterable<ServerWebSocket<WSData>>;
  activate?: () => Promise<boolean>;
}

/** Answers `{ opened }`: `false` means the browser keeps the page. */
export async function openInDesktopApp(req: Request, deps: DesktopHandoffDeps): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { path?: unknown } | null;
  const target = typeof body?.path === "string" ? parseTabRef(body.path) : null;
  const path = target && buildTabPath(target);
  if (!path) return Response.json({ error: "path must be a Topics permalink" }, { status: 400 });
  const shells = deps.fromThisMachine ? [...deps.sockets].filter((ws) => ws.data.desktopShell) : [];
  if (shells.length === 0 || !(await (deps.activate ?? activateDesktopApp)())) {
    return Response.json({ opened: false });
  }
  const frame = JSON.stringify({ type: "open-tab", path });
  for (const ws of shells) ws.send(frame);
  return Response.json({ opened: true });
}
