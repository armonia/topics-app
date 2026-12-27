/**
 * From a phone, the row of a chat that says «a page was opened» has to show
 * that page, on the same context, and a direct video that cannot connect gives
 * way to the rebuilt page. Chromium and, through the `webkit` project, the
 * engine of the phone.
 *
 * The tests stay in this file: the shard planner keys on the file a `test()` is
 * written in, and one written in a helper is planned as the helper and never run.
 *
 * @covers CHAT-BROWSER-02, NATIVE-HOST-01, BROWSER-VIDEO-FALLBACK-01
 */
import type { APIRequestContext, Page } from "@playwright/test";
import { readFileSync } from "fs";
import { resolve } from "path";
import { expect, test } from "./fixtures/test-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { closeAllBrowserContexts, createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { serveFixturePage, type FixturePage } from "./helpers/fixture-page-server";
import { E2E_BASE } from "./helpers/test-server";
import { hostEventFrames } from "../../shared/browser-ws-chunks";

hermetic(test);

const RRWEB_EVENTS = JSON.parse(readFileSync(resolve(__dirname, "./fixtures/rrweb-sample.json"), "utf-8")) as unknown[];
const HOSTED_URL = "https://example.com/hosted";

test.describe("the page a chat points at, from a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
  const ids = { window: `php-win-${stamp}`, closed: `php-closed-${stamp}`, mac: `php-mac-${stamp}` };
  const topics: Record<string, { id: string; name: string }> = {};
  let fixture: FixturePage;

  const state = async (request: APIRequestContext, key: string) => {
    const res = await request.get(`${E2E_BASE}/api/ui-state/${key}`);
    const body = (await res.json()) as { value?: unknown };
    return body.value ?? null;
  };
  const liveContexts = async (request: APIRequestContext) => {
    const body = (await (await request.get(`${E2E_BASE}/api/browser/status`)).json()) as { details?: { id: string }[] };
    return (body.details ?? []).map((d) => d.id);
  };
  const browserPanes = async (request: APIRequestContext) => {
    const snap = (await state(request, "pane-store-v2")) as { panes?: Record<string, { type?: string }> } | null;
    return Object.entries(snap?.panes ?? {}).filter(([, p]) => p.type === "browser").map(([id]) => id);
  };

  async function openChat(page: Page, key: keyof typeof ids): Promise<void> {
    await page.goto(`${E2E_BASE}/`);
    await page.locator("[data-sidebar]").getByText(topics[key].name, { exact: true }).first().tap();
    await expect(marker(page, key)).toBeVisible({ timeout: 15_000 });
  }
  const marker = (page: Page, key: keyof typeof ids) =>
    page.locator(`[data-testid="browser-open-marker"][data-context-id="${ids[key]}"]`).getByTestId("browser-open-marker-go").first();
  const phonePage = (page: Page) => page.getByTestId("phone-page");
  const mirror = (page: Page) => phonePage(page).locator('[data-testid="browser-dom-cobrowse"] iframe').contentFrame();
  const close = (page: Page) => page.getByTestId("phone-page").locator("header").first().getByRole("button").tap();

  test.beforeAll(async ({ request }) => {
    fixture = await serveFixturePage("agent-control-page.html");
    for (const key of Object.keys(ids) as (keyof typeof ids)[]) {
      const name = `phone-page-${key}-${stamp}`;
      const id = (await createTopic(request, name)).id;
      topics[key] = { id, name };
      const url = key === "mac" ? HOSTED_URL : fixture.url;
      await request.post(`${E2E_BASE}/api/test/topics/${id}/session-row`, {
        data: {
          role: "assistant", content: "Page opened.",
          blocks: [
            { kind: "tool", toolCall: { id: `o-${ids[key]}`, name: "mcp__topics__open_browser_pane", args: { url }, status: "success", result: `Opened browser pane at ${url} (title: Fixture) [contextId: ${ids[key]}]` } },
            { kind: "text", text: "Page opened." },
          ],
        },
      });
      // Two of the three live in the chat's window, as the Mac left them.
      if (key !== "closed") {
        await request.put(`${E2E_BASE}/api/ui-state/topic-browser:${id}`, {
          data: { mode: "min", minPos: { right: 24, bottom: 24 }, expandedWidth: null, tabs: [{ contextId: ids[key], url, title: "Fixture", openedBy: "agent" }], activeContextId: ids[key], promoted: [] },
        });
      }
    }
  });
  test.afterAll(async ({ request }) => {
    await closeAllBrowserContexts(request).catch(() => {});
    for (const t of Object.values(topics)) await deleteTopic(request, t.id).catch(() => {});
    await fixture?.close();
  });
  test.beforeEach(async ({ request }) => {
    await resetPaneStore(request, Object.values(topics).map((t) => t.id));
  });

  /** @covers CHAT-BROWSER-02 */
  test("a page in the chat's window takes the screen, 25 taps make one context and move nothing", async ({ page, request }) => {
    const windowBefore = await state(request, `topic-browser:${topics.window.id}`);
    await openChat(page, "window");
    const contextsBefore = await liveContexts(request);
    const panesBefore = await browserPanes(request);

    await marker(page, "window").tap();
    await expect(mirror(page).locator("#heading")).toHaveText("Agent control fixture", { timeout: 20_000 });
    await close(page);
    for (let i = 0; i < 23; i++) {
      await marker(page, "window").tap();
      await expect(phonePage(page)).toBeVisible();
      await close(page);
    }
    await marker(page, "window").tap();
    await expect(mirror(page).locator("#heading")).toHaveText("Agent control fixture", { timeout: 20_000 });

    const added = (await liveContexts(request)).filter((id) => !contextsBefore.includes(id));
    expect(added).toEqual([ids.window]);
    expect(await browserPanes(request)).toEqual(panesBefore);
    expect(await state(request, `topic-browser:${topics.window.id}`)).toEqual(windowBefore);
  });

  /** @covers CHAT-BROWSER-02 */
  test("the phone's back closes it and leaves the chat where it was", async ({ page }) => {
    await openChat(page, "window");
    const before = await marker(page, "window").boundingBox();
    const url = page.url();
    for (let i = 0; i < 2; i++) {
      await marker(page, "window").tap();
      await expect(phonePage(page)).toBeVisible();
      await page.goBack();
      await expect(phonePage(page)).toHaveCount(0);
      expect(page.url()).toBe(url);
      await expect(marker(page, "window")).toBeVisible();
      expect(await marker(page, "window").boundingBox()).toEqual(before);
    }
  });

  /** @covers CHAT-BROWSER-02 */
  test("a page that allows framing is still the agent's page, never a second copy in a frame", async ({ page }) => {
    await page.route("**/api/browsers/framable", (route) => route.fulfill({ json: { framable: true } }));
    await openChat(page, "window");
    await marker(page, "window").tap();
    await expect(mirror(page).locator("#heading")).toHaveText("Agent control fixture", { timeout: 20_000 });
    await expect(page.getByTestId("browser-iframe")).toHaveCount(0);
  });

  /** @covers CHAT-BROWSER-02 */
  test("a closed page comes back on its own context", async ({ page, request }) => {
    await openChat(page, "closed");
    for (let i = 0; i < 2; i++) {
      await marker(page, "closed").tap();
      await expect(phonePage(page)).toHaveAttribute("data-context-id", ids.closed);
      await expect(mirror(page).locator("#heading")).toHaveText("Agent control fixture", { timeout: 20_000 });
      await close(page);
    }
    expect((await liveContexts(request)).filter((id) => id === ids.closed)).toHaveLength(1);
    expect(await browserPanes(request)).toEqual([]);
  });

  /** @covers CHAT-BROWSER-02, NATIVE-HOST-01 */
  test("a page held by the Mac's own window is shown on the phone, and the Mac's window stays as it is", async ({ page, context, request }) => {
    const windowBefore = await state(request, `topic-browser:${topics.mac.id}`);
    const host = await context.newPage();
    await startFakeHost(host, ids.mac);
    await openChat(page, "mac");
    await marker(page, "mac").tap();
    await expect(mirror(page).locator("#hi")).toHaveText("DOM COBROWSE OK", { timeout: 20_000 });
    expect(await state(request, `topic-browser:${topics.mac.id}`)).toEqual(windowBefore);
    await host.close();
  });

  /** @covers BROWSER-VIDEO-FALLBACK-01 */
  test("direct video that cannot connect gives way to the rebuilt page, and says so", async ({ page, context }) => {
    test.setTimeout(60_000);
    // Outside the home network: signalling works, ICE stays on 'checking'.
    await context.addInitScript(() => {
      (window as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = class {
        iceConnectionState = "new";
        oniceconnectionstatechange: (() => void) | null = null;
        createDataChannel() { return { close() {}, send() {}, readyState: "connecting" }; }
        addTransceiver() {}
        close() {}
        createOffer() { return Promise.resolve({ type: "offer", sdp: "v=0" }); }
        setLocalDescription() {
          setTimeout(() => { this.iceConnectionState = "checking"; this.oniceconnectionstatechange?.(); }, 200);
          return Promise.resolve();
        }
        setRemoteDescription() { return Promise.resolve(); }
        addIceCandidate() { return Promise.resolve(); }
      };
    });
    let forced = false;
    await page.routeWebSocket(/\/ws\/browser\//, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => { if (!String(m).includes('"webrtc_')) server.send(m); });
      server.onMessage((m) => {
        ws.send(m);
        if (!forced && String(m).includes('"dom_event')) {
          forced = true;
          setTimeout(() => ws.send(JSON.stringify({ type: "render_mode", mode: "video" })), 500);
        }
      });
    });
    await openChat(page, "window");
    await marker(page, "window").tap();
    await expect(phonePage(page).getByText(/direct video|video diretto/i)).toBeVisible({ timeout: 15_000 });
    // A piece of news, not an error: the page is there.
    await expect(phonePage(page).getByTestId("browser-video-gave-up")).toHaveAttribute("role", "status", { timeout: 15_000 });
    // The two close buttons, one under the other: same column, same 4px above,
    // below and to the right (the strip's own 1px border apart), 44px to a finger.
    for (const strip of [phonePage(page).locator("header").first(), phonePage(page).getByTestId("browser-video-gave-up")]) {
      const around = (await strip.boundingBox())!;
      const button = (await strip.getByRole("button").boundingBox())!;
      expect([button.width, button.height, button.y - around.y, around.y + around.height - 1 - (button.y + button.height), around.x + around.width - (button.x + button.width)]).toEqual([44, 44, 4, 4, 4]);
    }
    await expect(mirror(page).locator("#heading")).toHaveText("Agent control fixture", { timeout: 15_000 });
  });
});

/** A socket speaking the native pane's protocol, as in `browser-native-host-sync`. */
async function startFakeHost(hostPage: Page, ctx: string): Promise<void> {
  const frames = hostEventFrames(RRWEB_EVENTS, `initial-${Date.now()}`);
  await hostPage.goto(`${E2E_BASE}/api/version`);
  await hostPage.evaluate(
    async ({ ctx, frames, url }) => {
      const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/ws/browser/${encodeURIComponent(ctx)}?executor=1`);
      (window as unknown as { __host: WebSocket }).__host = ws;
      const acked = new Promise<void>((res, rej) => {
        ws.addEventListener("message", (ev) => {
          const m = JSON.parse((ev as MessageEvent).data as string) as { type?: string };
          if (m.type === "native_dom_host_ack") { ws.send(JSON.stringify({ type: "host_page", url, title: "Hosted" })); res(); }
          if (m.type === "host_dom_start") for (const f of frames) ws.send(f);
        });
        ws.addEventListener("error", () => rej(new Error("host socket error")));
      });
      await new Promise<void>((res) => ws.addEventListener("open", () => res()));
      ws.send(JSON.stringify({ type: "register_native_executor" }));
      ws.send(JSON.stringify({ type: "native_dom_host" }));
      await acked;
    },
    { ctx, frames, url: HOSTED_URL },
  );
}
