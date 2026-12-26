/**
 * A video or audio file opened AS A PAGE (the browser pane, a new tab).
 *
 * Left to itself the web engine builds its own media document, which adds
 * `autoplay` and sound on. Nothing in the app can switch that off from outside,
 * so a navigation gets this page instead: stopped, muted, the person presses
 * play. Subresources (`<video src>`, downloads) keep getting the bytes.
 */

import { withFirstFrame } from "../shared/media-kind";
import { escapeHtml } from "./lib/escape-html";
import { wantsHtml } from "./media-error-page";

/** Query flag the player's own source carries: "give me the file, not the page". */
export const RAW_MEDIA_PARAM = "raw";

export function isPlayableMedia(contentType: string): boolean {
  return /^(video|audio)\//i.test(contentType);
}

/** `true` when a playable file is being asked for as a document. */
export function wantsPlayerPage(req: Request, url: URL, contentType: string): boolean {
  if (!isPlayableMedia(contentType) || url.searchParams.has(RAW_MEDIA_PARAM)) return false;
  // `Sec-Fetch-Dest` is only sent to trustworthy origins: over plain http on
  // the LAN the `Accept` header is all there is.
  const dest = req.headers.get("sec-fetch-dest");
  if (dest) return dest === "document" || dest === "iframe" || dest === "frame";
  return wantsHtml(req.headers.get("accept"));
}

export function mediaPlayerResponse(url: URL, contentType: string, fileName: string): Response {
  const tag = contentType.toLowerCase().startsWith("audio/") ? "audio" : "video";
  // Query only: it resolves against the page's own path, behind any prefix.
  const file = `${url.search}&${RAW_MEDIA_PARAM}=1`;
  const src = tag === "video" ? withFirstFrame(file, fileName) : file;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(fileName)}</title>
<style>
body { margin:0; height:100vh; display:flex; align-items:center; justify-content:center; background:#000; }
video { max-width:100vw; max-height:100vh; }
audio { width:min(32rem, 92vw); }
</style></head><body>
<${tag} src="${escapeHtml(src)}" controls muted playsinline preload="metadata"></${tag}>
</body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
