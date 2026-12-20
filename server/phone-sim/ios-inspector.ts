/**
 * Page console of Safari in the iOS Simulator, read from the Web Inspector.
 * Speaks the Remote Inspector protocol of the simulator's webinspectord (binary plists over a
 * unix socket), then the WebKit inspector protocol wrapped in Target messages. macOS only.
 */
import { randomUUID } from "crypto";
import { connect } from "net";
import { decodeProperties, encodeProperties } from "./bplist";

export interface ConsoleCapture {
  /** The page the lines come from (its URL as the inspector reports it). */
  page: string;
  lines: string[];
}

type Msg = { __selector: string; __argument: Record<string, unknown> };
type Listing = Record<string, { WIRURLKey?: string }>;

const same = (a: string, b: string) => a.replace(/\/$/, "") === b.replace(/\/$/, "");

function formatMessage(p: { message: { level?: string; text?: string; url?: string; line?: number; type?: string } }): string {
  const m = p.message;
  const where = m.url ? ` (${m.url}${m.line ? `:${m.line}` : ""})` : "";
  return `[${m.level ?? "log"}] ${m.text ?? ""}${where}`;
}

/**
 * Attaches to the page (the one at `url`, else the newest) and returns its console lines for `seconds`.
 * `reload` reloads the page once after attaching: the inspector does not replay what the page logged
 * before we attached, so without it the load-time output is missed.
 */
export function captureConsole(socketPath: string, opts: { url?: string; seconds: number; reload: boolean }): Promise<ConsoleCapture> {
  return new Promise((resolve, reject) => {
    const conn = randomUUID().toUpperCase();
    const sender = randomUUID().toUpperCase();
    const sock = connect(socketPath);
    const lines: string[] = [];
    let inbox = Buffer.alloc(0);
    let app = "";
    let page = 0;
    let pageUrl = "";
    let seq = 0;
    let finished = false;
    const done = (err?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(attachTimer);
      clearTimeout(grace);
      clearTimeout(endTimer);
      sock.destroy();
      if (err) reject(err); else resolve({ page: pageUrl, lines });
    };
    const send = (selector: string, argument: Record<string, unknown>) => {
      const body = encodeProperties({ __selector: selector, __argument: argument });
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.length);
      sock.write(Buffer.concat([head, body]));
    };
    const route = { WIRConnectionIdentifierKey: conn, WIRSenderKey: sender };
    const toPage = (targetId: string, method: string) => {
      const inner = JSON.stringify({ id: ++seq, method });
      const outer = JSON.stringify({ id: ++seq, method: "Target.sendMessageToTarget", params: { targetId, message: inner } });
      send("_rpc_forwardSocketData:", { ...route, WIRApplicationIdentifierKey: app, WIRPageIdentifierKey: page, WIRSocketDataKey: Buffer.from(outer) });
    };
    let endTimer: ReturnType<typeof setTimeout>;
    const attachTimer = setTimeout(() => done(new Error("no Safari page is visible to the Web Inspector")), 8000);
    const attach = (id: string, listing: Listing, appId: string) => {
      app = appId;
      page = Number(id);
      pageUrl = listing[id]?.WIRURLKey ?? "";
      clearTimeout(attachTimer);
      endTimer = setTimeout(() => done(), opts.seconds * 1000);
      send("_rpc_forwardSocketSetup:", { ...route, WIRApplicationIdentifierKey: app, WIRPageIdentifierKey: page, WIRAutomaticallyPause: false });
    };
    const onTarget = (j: { method?: string; params?: Record<string, unknown> }) => {
      const info = j.params?.targetInfo as { type?: string; targetId?: string } | undefined;
      if (j.method === "Target.targetCreated" && info?.type === "page" && info.targetId) {
        const id = info.targetId;
        toPage(id, "Console.enable");
        toPage(id, "Runtime.enable");
        // The reload makes the page log again; later page targets (navigations) only need the enable.
        if (opts.reload && !reloaded) { reloaded = true; toPage(id, "Page.reload"); }
      } else if (j.method === "Target.dispatchMessageFromTarget") {
        let inner: { method?: string; params?: Record<string, unknown> };
        try { inner = JSON.parse(j.params?.message as string); } catch { return; }
        if (inner.method === "Console.messageAdded") lines.push(formatMessage(inner.params as Parameters<typeof formatMessage>[0]));
        else if (inner.method === "Runtime.exceptionThrown") lines.push(`[error] ${(inner.params?.exceptionDetails as { text?: string } | undefined)?.text ?? "uncaught exception"}`);
      }
    };
    let reloaded = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    sock.on("error", (e) => done(e));
    sock.on("connect", () => {
      send("_rpc_reportIdentifier:", { WIRConnectionIdentifierKey: conn });
      send("_rpc_getConnectedApplications:", { WIRConnectionIdentifierKey: conn });
    });
    sock.on("data", (d: Buffer) => {
      inbox = Buffer.concat([inbox, d]);
      while (inbox.length >= 4) {
        const n = inbox.readUInt32BE(0);
        if (inbox.length < 4 + n) break;
        let m: Msg;
        try { m = decodeProperties(inbox.subarray(4, 4 + n)) as Msg; } catch { inbox = inbox.subarray(4 + n); continue; }
        inbox = inbox.subarray(4 + n);
        const a = m.__argument ?? {};
        if (m.__selector === "_rpc_applicationSentListing:" && !page) {
          const listing = (a.WIRListingKey ?? {}) as Listing;
          const ids = Object.keys(listing);
          if (!ids.length) continue;
          const hit = opts.url ? ids.find((i) => same(listing[i].WIRURLKey ?? "", opts.url as string)) : undefined;
          const appId = a.WIRApplicationIdentifierKey as string;
          const newest = String(Math.max(...ids.map(Number)));
          if (hit || !opts.url) attach(hit ?? newest, listing, appId);
          // The page may have redirected, so its URL never matches: after a short grace take the newest one.
          else if (!grace) grace = setTimeout(() => { if (!page) attach(newest, listing, appId); }, 2500);
        } else if (m.__selector === "_rpc_applicationSentData:" && Buffer.isBuffer(a.WIRMessageDataKey)) {
          try { onTarget(JSON.parse(a.WIRMessageDataKey.toString())); } catch { /* not JSON: ignore */ }
        }
      }
    });
  });
}

/** The webinspectord socket of one simulator: the unix socket held by that device's launchd_sim. */
export async function findInspectorSocket(
  run: (cmd: string[]) => Promise<{ code: number; stdout: string }>,
  udid: string,
): Promise<string | null> {
  const l = await run(["lsof", "-aUc", "launchd_sim", "-Fpn"]);
  if (l.code !== 0) return null;
  let pid = "";
  for (const line of l.stdout.split("\n")) {
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("n") && line.endsWith("com.apple.webinspectord_sim.socket") && pid) {
      const ps = await run(["ps", "-o", "command=", "-p", pid]);
      if (ps.stdout.includes(udid)) return line.slice(1);
    }
  }
  return null;
}
