import type { Page } from "@playwright/test";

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
    server.onmessage = (e: MessageEvent<string | ArrayBuffer>) => inPage.send(typeof e.data === "string" ? e.data : Buffer.from(e.data));
    server.onclose = () => { void inPage.close(); };
    inPage.onClose(() => server.close());
  });
}
