/** Waiting for a native pane's page to load, and saying where it ended up. */
import type { Invoke } from './tauriBrowserOps';

/**
 * Poll until the pane's document is at `origin` (when given) and past 'loading' —
 * the native stand-in for Playwright's goto(waitUntil:'domcontentloaded'), since
 * `browser_navigate` returns before WKWebView finishes the load. Checks first,
 * then sleeps, so an already-settled page returns immediately; a mid-navigation
 * eval failure just retries. Best-effort: on timeout the caller proceeds anyway
 * (mirrors the server's catch-and-continue around goto).
 *
 * Returns whether the document really settled AND the address the view ended
 * up on: a caller that reports readiness to an agent must be able to tell
 * "loaded" from "gave up waiting", and to say WHERE the pane actually is.
 */
export async function waitForPaneLoad(
  id: string,
  invoke: Invoke,
  origin: string | null,
  timeoutMs: number,
  marker?: string,
): Promise<PaneLoadOutcome> {
  const probeJs = 'JSON.stringify({origin:location.origin,href:location.href,ready:document.readyState,marker:window.__topicsVerifyMark})';
  const deadline = Date.now() + timeoutMs;
  let href = '';
  for (;;) {
    try {
      const raw = await invoke<string>('browser_eval_js', { id, js: probeJs });
      const s = JSON.parse(raw || '{}') as { origin?: string; href?: string; ready?: string; marker?: string };
      if (typeof s.href === 'string' && s.href) href = s.href;
      const settled = marker === undefined
        ? Boolean(s.ready && s.ready !== 'loading')
        : s.marker !== marker && s.ready === 'complete';
      if ((!origin || s.origin === origin) && settled) return { ready: true, href };
    } catch {
      // Execution context mid-swap, or a document that refuses every script
      // (`content-security-policy: sandbox`, as /api/media serves HTML). Only
      // the view can tell the two apart: it knows its address and whether it
      // is still loading without asking the page.
      const view = await readViewState(id, invoke);
      if (view) {
        href = view.url;
        if (!view.loading && (!origin || originOf(view.url) === origin)) return { ready: true, href };
      }
    }
    if (Date.now() >= deadline) return { ready: false, href };
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** What the webview itself says it is showing, or null where the shell cannot
 *  answer (an older shell, or an engine without the command). */
async function readViewState(id: string, invoke: Invoke): Promise<{ url: string; loading: boolean } | null> {
  try {
    const s = await invoke<{ url?: unknown; loading?: unknown } | null>('browser_page_state', { id });
    if (typeof s?.url !== 'string' || !s.url || typeof s.loading !== 'boolean') return null;
    return { url: s.url, loading: s.loading };
  } catch {
    return null;
  }
}

/**
 * What the wait actually observed: settled or not, and the address the view was
 * on at the last probe. The second half is the honest half — a navigation that
 * never happened leaves the pane on `about:blank`, and until this came back the
 * caller had no way to know.
 */
interface PaneLoadOutcome {
  ready: boolean;
  /** Address at the last answer, from the page or the view; '' when neither did. */
  href: string;
}

/**
 * The origin to match while waiting for a navigation, or null when matching it
 * would be meaningless. Only http(s) pages have a stable origin to compare:
 * about:/data:/blob: report "null" and a media ref can redirect, so for those
 * we wait on readyState alone instead of on an origin that will never arrive.
 */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}
