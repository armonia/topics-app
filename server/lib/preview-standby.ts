/**
 * The listener on a sleeping preview's port (`services/preview-idle.ts`): the
 * first request starts the preview again and gets a page that reloads itself.
 */
import type { PortHold } from "../services/preview-idle";

const HEADER = "x-preview-standby";

/** It polls from the page already loaded: while the preview boots nothing listens, and a plain reload would stop on the browser's error page. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Preview</title>
<body style="font:14px system-ui;margin:2rem">Starting the preview again, this page reloads by itself.
<script>setInterval(function(){fetch(location.href,{cache:"no-store"}).then(function(r){if(!r.headers.get("${HEADER}"))location.reload()}).catch(function(){})},3000)</script></body>`;

export function holdPreviewPort(port: number, onRequest: () => void): PortHold | null {
  try {
    let asked = false;
    const server = Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch: () => {
        if (!asked) {
          asked = true;
          // After this answer has left: waking stops this listener to free the port.
          setTimeout(onRequest, 100);
        }
        return new Response(PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "retry-after": "5", [HEADER]: "1" } });
      },
    });
    return { stop: () => server.stop() };
  } catch (err) {
    console.warn(`[preview] cannot hold :${port} for a sleeping preview:`, err);
    return null;
  }
}
