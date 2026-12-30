import type { Page } from "@playwright/test";
import WebSocket from "ws"; // not the global: CI runs these on Node 20, which has none

/**
 * Playwright's WebKit refuses the compression the server offers on its sockets
 * («Sec-WebSocket-Extensions header is invalid»): no terminal ever attaches
 * there. The messages of a terminal go through the runner, untouched.
 */
export async function carryTerminals(page: Page): Promise<void> {
  await page.routeWebSocket(/\/ws\/terminal\//, (inPage) => {
    const server = new WebSocket(inPage.url());
    server.binaryType = "arraybuffer";
    const early: (string | Uint8Array<ArrayBuffer>)[] = [];
    inPage.onMessage((said) => { const m = typeof said === "string" ? said : new Uint8Array(said); if (server.readyState === WebSocket.OPEN) server.send(m); else early.push(m); });
    server.onopen = () => { for (const m of early.splice(0)) server.send(m); };
    server.onmessage = ({ data }) => inPage.send(typeof data === "string" ? data : Buffer.from(data as ArrayBuffer));
    server.onclose = () => { void inPage.close(); };
    inPage.onClose(() => server.close());
  });
}
