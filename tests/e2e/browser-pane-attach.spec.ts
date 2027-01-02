/**
 * OPEN_BROWSER_PANE HAS TO END WITH AN ATTACHED PANE (card c5c1c68f).
 *
 * On 24/09 an agent in a project topic called `open_browser_pane`, and after
 * 8.5 s the tool answered that NO visible pane was mounted: no
 * `/ws/browser/<ctx>` socket attached, and the tab never showed. The server's
 * half of the sequence was sound: `browser:navigate`, 2.5 s for a pane to
 * attach, then `browser:force-open` and 2.5 s more. The client's half lost it,
 * because neither branch of force-open ever activated a pane that already
 * existed in a project window that was not mounted:
 *   - owner known (the window was mounted once, then evicted by residency,
 *     which keeps three hidden project windows): the project was brought to
 *     the front and nothing else. The window remounted with its saved layout,
 *     the browser a background tab of its cell, and nobody activated it;
 *   - no owner (the window never mounted in this session): the reopen path ran,
 *     and it leaves a pane that is already in a group where it is.
 *
 * WHAT IS REPLAYED, AND WHY. The first two tests play the server's two
 * broadcasts on the app socket instead of calling the route, with the route's
 * own wait around force-open. With no pane attached, step
 * 3 of the route navigates a headless Chromium context, and no Chromium runs on
 * this Mac. Once the pane has attached, the real route is called and answers
 * through the pane, which is what the agent reads.
 *
 * The pane is the native one: `__TAURI_INTERNALS__` is faked (by
 * `helpers/fake-tauri-shell.ts`, like every spec), so it registers as the executor of
 * its context over a real socket to the test server, as the WKWebView pane
 * does in production.
 */
import { expect, test, type APIRequestContext, type Page, type WebSocketRoute } from "@playwright/test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { goToApp } from "./helpers";
import { createTopic } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { restartTestServer } from "./helpers/restart-test-server";
import { hermetic } from "./fixtures/hermetic";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { slackMs } from "../helpers/time-slack";
import { projectPanesKey } from "../../shared/project-keys";
import { TerminalPage } from "./fixtures/terminal.fixture";
import {
  cleanupTerminalTopic,
  gotoTerminalProject,
  openShellViaSidebar,
  resetTerminalWorkspace,
  seedTerminalTopic,
} from "./helpers/terminal-workspace";
import { bringTabForward } from "./helpers/tab-front";

hermetic(test);

/** `PANE_WAIT_MS` of `server/routes/browser-bridge.ts`: how long the route
 *  waits for a pane to attach after force-open before answering `visible:false`. */
const PANE_WAIT_MS = 2_500;
const APP_WS = /\/ws(\?|$)/;

/** A fresh project directory, by its canonical path (the one the app keys on). */
function makeProject(tag: string): string {
  const dir = join(tmpdir(), `e2e-pane-attach-${tag}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), "{}");
  return realpathSync(dir);
}

const projectPaneId = (path: string): string => `project:${encodeURIComponent(path)}`;

/**
 * The app-level tab strip: one project tab per path, in this order. Written in
 * one PUT, because the order and the set are the precondition and the helpers
 * that append one tab at a time leave both to the timing of their writes.
 */
async function seedProjectTabs(request: APIRequestContext, paths: string[]): Promise<void> {
  const cur = (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).json()) as { value?: { lastSeq?: number } };
  const ids = paths.map(projectPaneId);
  const put = await request.put(`${E2E_BASE}/api/ui-state/pane-store-v2`, {
    data: {
      panes: Object.fromEntries(ids.map((id, i) => [id, { id, type: "project", title: `P${i}`, projectPath: paths[i] }])),
      groups: { "group:default": { id: "group:default", paneIds: ids, splitRatio: 1, splitAxis: "horizontal" } },
      groupOrder: ["group:default"],
      closedStack: [],
      projects: {},
      lastSeq: (cur.value?.lastSeq ?? 0) + 1,
    },
  });
  expect(put.ok(), "the project tabs are seeded").toBeTruthy();
}

/** A project's inner layout: its chat, and a browser pane on the same context. */
async function seedProjectLayout(request: APIRequestContext, path: string, topicId: string | null): Promise<void> {
  const put = await request.put(`${E2E_BASE}/api/ui-state/${projectPanesKey(path)}`, {
    data: topicId
      ? {
          nonChatPanes: [{ id: `browser:${topicId}`, type: "browser", title: "Project page", url: "https://example.com/before", projectPath: path }],
          openChatTopicIds: [topicId],
          activeChatTopicId: topicId,
        }
      : { nonChatPanes: [], openChatTopicIds: [] },
  });
  expect(put.ok(), "the project layout is seeded").toBeTruthy();
}

/** The Tauri shell, faked (the loopback proxy sent home by the helper), every command answered. */
async function fakeShell(page: Page): Promise<void> {
  await fakeTauriShell(page, () => (cmd: string) => {
    if (cmd === "browser_devtools_open") return Promise.resolve(false);
    if (cmd.startsWith("browser_take_") || cmd === "browser_download_progress") return Promise.resolve([]);
    return Promise.resolve(null);
  });
}

/**
 * What the page says and does about pane sockets, stamped with the test clock.
 * `[pane-attach]` lines are the client's own trace; they are attached to the
 * report so a red run says which branch was taken without a rerun.
 */
function watchPage(page: Page, ctx: string) {
  const t0 = Date.now();
  const lines: string[] = [];
  const opens: number[] = [];
  const closes: number[] = [];
  page.on("console", (m) => {
    const text = m.text();
    if (text.includes("[pane-attach]")) lines.push(`${Date.now() - t0}ms ${text}`);
  });
  page.on("websocket", (ws) => {
    if (!ws.url().includes(`/ws/browser/${ctx}`)) return;
    opens.push(Date.now());
    lines.push(`${Date.now() - t0}ms pane socket OPEN`);
    ws.on("close", () => {
      closes.push(Date.now());
      lines.push(`${Date.now() - t0}ms pane socket CLOSE`);
    });
  });
  return {
    lines,
    /** Pane sockets opened for this context since `since` (epoch ms). */
    opensSince: (since: number) => opens.filter((t) => t >= since).length,
    /** Pane sockets closed for this context since `since` (epoch ms). */
    closesSince: (since: number) => closes.filter((t) => t >= since).length,
    attach: async () => test.info().attach("pane-attach trace", { body: lines.join("\n"), contentType: "text/plain" }),
  };
}

/** Pass-through proxy on the app socket, so server frames can be played into it. */
async function proxyAppSocket(page: Page): Promise<{ send: (frame: Record<string, unknown>) => void; connections: () => number }> {
  let route: WebSocketRoute | null = null;
  let connections = 0;
  await page.routeWebSocket(APP_WS, (ws) => {
    route = ws;
    connections += 1;
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => ws.send(m));
  });
  return {
    send: (frame) => {
      if (!route) throw new Error("the app socket is not connected yet");
      route.send(JSON.stringify(frame));
    },
    connections: () => connections,
  };
}

/** The browser's spawner as the page recorded it (session storage), or null. */
const spawnerOf = (page: Page, ctx: string) =>
  page.evaluate((c) => {
    const raw = sessionStorage.getItem("topics:browser-spawners:v1");
    return raw ? ((JSON.parse(raw) as { browserToTopic?: Record<string, string> }).browserToTopic?.[c] ?? null) : null;
  }, ctx);

/** The project browser's row in the sidebar, by the title the layout seeds. */
const sidebarBrowserRow = (page: Page) =>
  page.getByRole("navigation", { name: "Topics sidebar" }).getByText("Project page", { exact: true }).first();
const projectTab = (page: Page, path: string) => page.locator(`[role="tab"][data-pane-id="${projectPaneId(path)}"]`).first();
const innerTab = (page: Page, paneId: string) => page.locator(`[role="tab"][data-pane-id="${paneId}"]`).first();

/**
 * Show the project, SHOW its browser until the pane has attached, then make
 * its CHAT the active tab of the cell, so the browser is a background tab
 * there: the shape of the card. The browser was visible once, so it stays
 * mounted as long as its window does.
 *
 * "Visible once" is DONE here, not assumed. A background tab is mounted only
 * after it has been shown (residency), and whether the restored window shows
 * the browser first depends on what reaches the page first: with the saved
 * layout already in the page it is the first pane and active for a moment;
 * with the topic list first (a loaded runner) the chat is added alone, the
 * browser joins as a background tab and is never mounted, and the pane socket
 * never opens (CI run 36495378921: chat tab first, no "pane socket opened").
 */
async function leaveBrowserInBackground(
  page: Page,
  path: string,
  topicId: string,
  watch: { opensSince: (since: number) => number },
): Promise<void> {
  await bringTabForward(projectTab(page, path));
  const browser = innerTab(page, `browser:${topicId}`);
  await bringTabForward(browser);
  await expect(browser).toHaveAttribute("data-active", "true");
  await expect
    .poll(() => watch.opensSince(0), { timeout: 15_000, message: "the browser, shown, mounts and attaches its pane socket" })
    .toBeGreaterThan(0);
  await innerTab(page, `chat:${topicId}`).click();
  await expect(innerTab(page, `chat:${topicId}`)).toHaveAttribute("data-active", "true");
  await expect(innerTab(page, `browser:${topicId}`)).toHaveAttribute("data-active", "false");
}

/**
 * The server's two broadcasts of `open_browser_pane` when no pane attaches:
 * navigate, the route's wait, force-open. Returns when force-open was played.
 *
 * The wait is the page's clock run forward, not a sleep (the page must have
 * installed Playwright's clock). It is not decoration: in those 2.5 s
 * residency forgets the panes of a window it evicted (1.5 s after the
 * eviction), and a window that comes back before that remounts its background
 * browser hidden. On 24/09 the eviction was minutes old.
 */
async function replayOpenPaneWithoutAttach(page: Page, app: { send: (f: Record<string, unknown>) => void }, ctx: string, url: string): Promise<number> {
  app.send({ type: "browser:navigate", topicId: ctx, contextId: ctx, url });
  await page.clock.runFor(PANE_WAIT_MS);
  const at = Date.now();
  app.send({ type: "browser:force-open", contextId: ctx, url });
  return at;
}

/**
 * The pane's executor socket, passed through. `ops()` are the tool-calls the
 * server delegated to the pane over it, reconnections included: the only proof
 * that a navigation reached the pane, since the headless side answers
 * `visible: true` as well wherever a Chromium is installed. With
 * `holdRegistration`, its `register_native_executor` is held back until
 * `release()`: the window between the socket's open and its registration, kept
 * open for as long as the test needs it.
 */
async function proxyExecutorSocket(page: Page, ctx: string, { holdRegistration = false } = {}) {
  let held: (() => void) | null = null;
  let released = !holdRegistration;
  const ops: Array<{ tool?: string; args?: { url?: string } }> = [];
  await page.routeWebSocket(new RegExp(`/ws/browser/${ctx}\\?`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      if (!released && typeof m === "string" && m.includes('"register_native_executor"')) {
        held = () => server.send(m);
        return;
      }
      server.send(m);
    });
    server.onMessage((m) => {
      if (typeof m === "string" && m.includes('"browser_op"')) ops.push(JSON.parse(m) as { tool?: string; args?: { url?: string } });
      ws.send(m);
    });
  });
  return {
    held: () => held !== null,
    release: () => {
      released = true;
      held?.();
    },
    ops: () => ops,
  };
}

/** The route the MCP tool calls, once a pane is attached to answer it. */
async function openPaneRoute(request: APIRequestContext, topicId: string, url: string) {
  const res = await request.post(`${E2E_BASE}/api/topics/${topicId}/browser/open-pane`, { data: { url } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as { url: string; visible: boolean };
}

test.describe("open_browser_pane attaches the project pane", () => {
  test.describe.configure({ timeout: 150_000 });

  /**
   * The owner window IS mounted, and force-open arrives alone: the case of a
   * window that mounted after the navigate went by. Its browser is a
   * background tab that was never shown in this page, so it is not mounted.
   * Next to it, a cell with a chat that belongs to no project. That cell is
   * the trap: it claims `browser:open-and-navigate` whenever the detail has no
   * `topicId`, and opens a second browser of its own on a fresh context.
   */
  test("the owning project window is mounted: force-open activates its background tab, and no other cell opens a browser", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const topic = await createTopic(request, "Pane attach, mounted owner", { projectPath: owner });
    const loose = await createTopic(request, "Pane attach, a chat of no project");
    const ctx = topic.id;
    await seedProjectLayout(request, owner, ctx);
    const ownerTab = projectPaneId(owner);
    const cur = (await (await request.get(`${E2E_BASE}/api/ui-state/pane-store-v2`)).json()) as { value?: { lastSeq?: number } };
    const put = await request.put(`${E2E_BASE}/api/ui-state/pane-store-v2`, {
      data: {
        panes: {
          [ownerTab]: { id: ownerTab, type: "project", title: "owner", projectPath: owner },
          [loose.id]: { id: loose.id, type: "chat", title: "", topicId: loose.id },
        },
        groups: { "group:default": { id: "group:default", paneIds: [ownerTab, loose.id], splitRatio: 1, splitAxis: "horizontal" } },
        groupOrder: ["group:default"],
        closedStack: [],
        projects: {},
        lastSeq: (cur.value?.lastSeq ?? 0) + 1,
      },
    });
    expect(put.ok(), "the tabs are seeded").toBeTruthy();

    await page.clock.install();
    await fakeShell(page);
    const app = await proxyAppSocket(page);
    const watch = watchPage(page, ctx);
    try {
      // The chat of no project in a cell of its own, beside the project's cell,
      // written from a same-origin document that is not the app. Not
      // `/favicon.ico`: once the context has an HTTP route (the shell fake's
      // belt), Playwright aborts every request for that path, the page stays on
      // about:blank and its storage is denied.
      await page.goto("/manifest.json", { waitUntil: "commit" });
      await page.evaluate((cells) => {
        const grid = JSON.stringify({ gridRows: [], gridRowHeights: [], soloCells: cells });
        localStorage.setItem("topics-panel-grid-layout", grid);
        localStorage.setItem("topics-panel-grid-layout:space:default", grid);
      }, [[loose.id]]);
      await goToApp(page);
      await expect(page.locator('[data-testid="panel-tab-bar"]').first()).toBeVisible({ timeout: 15_000 });
      await leaveBrowserInBackground(page, owner, ctx, watch);

      // After a reload the browser has not been shown in this page, so the
      // mounted window leaves it unmounted.
      const connectionsBefore = app.connections();
      const reloadedAt = Date.now();
      await page.reload();
      await expect(innerTab(page, `chat:${ctx}`)).toHaveAttribute("data-active", "true", { timeout: 15_000 });
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "false");
      await expect.poll(() => app.connections(), { timeout: 15_000 }).toBeGreaterThan(connectionsBefore);
      expect(watch.opensSince(reloadedAt), "no pane socket before force-open").toBe(0);

      const url = "https://example.com/opened-by-the-agent";
      const forcedAt = Date.now();
      app.send({ type: "browser:force-open", contextId: ctx, url });
      await expect
        .poll(() => watch.opensSince(forcedAt), { timeout: slackMs(PANE_WAIT_MS), message: "a pane socket attaches within the route's wait after force-open" })
        .toBeGreaterThan(0);
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");
      await expect(page.locator('[role="tab"][data-pane-id^="browser:"]'), "one browser tab, the project's").toHaveCount(1);
      // No navigate reached this window, so nothing recorded who opened the
      // browser: the hand-over records the chat (a chat's context IS its
      // topic id), as a navigate would have.
      expect(await spawnerOf(page, ctx), "the chat is the browser's spawner").toBe(ctx);

      const answer = await openPaneRoute(request, ctx, url);
      expect(answer.visible).toBe(true);
      await expect(page.locator('[role="tab"][data-pane-id^="browser:"]'), "still one browser tab").toHaveCount(1);
    } finally {
      await watch.attach();
    }
  });

  test("the owning project window never mounted in this session: force-open shows the tab and it attaches", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const other = makeProject("other");
    const topic = await createTopic(request, "Pane attach, never mounted", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner, other]);
    await seedProjectLayout(request, owner, ctx);
    await seedProjectLayout(request, other, null);

    await page.clock.install();
    await fakeShell(page);
    const app = await proxyAppSocket(page);
    const watch = watchPage(page, ctx);
    try {
      await goToApp(page);
      await leaveBrowserInBackground(page, owner, ctx, watch);
      await bringTabForward(projectTab(page, other));
      await expect(projectTab(page, other)).toHaveAttribute("data-active", "true");

      // A reload with the OTHER project on screen: the owner's window is a tab
      // that nothing shows, so it is not mounted and its pane has no socket.
      const connectionsBefore = app.connections();
      const reloadedAt = Date.now();
      await page.reload();
      await expect(projectTab(page, other)).toHaveAttribute("data-active", "true", { timeout: 15_000 });
      await expect.poll(() => app.connections(), { timeout: 15_000 }).toBeGreaterThan(connectionsBefore);
      await expect(innerTab(page, `chat:${ctx}`), "the owner's window is not mounted").toHaveCount(0);
      expect(watch.opensSince(reloadedAt), "no pane socket before open_browser_pane").toBe(0);

      const url = "https://example.com/opened-by-the-agent";
      const forcedAt = await replayOpenPaneWithoutAttach(page, app, ctx, url);
      await expect
        .poll(() => watch.opensSince(forcedAt), { timeout: slackMs(PANE_WAIT_MS), message: "a pane socket attaches within the route's wait after force-open" })
        .toBeGreaterThan(0);
      await expect(projectTab(page, owner)).toHaveAttribute("data-active", "true");
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");

      const answer = await openPaneRoute(request, ctx, url);
      expect(answer.visible).toBe(true);
    } finally {
      await watch.attach();
    }
  });

  test("the owning project window was evicted by residency: force-open shows the background tab and it attaches", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    // Five project tabs, as on the machine of 24/09: residency keeps three
    // hidden project windows mounted, so visiting four others evicts the first.
    const owner = makeProject("owner");
    const others = [1, 2, 3, 4].map((i) => makeProject(`other${i}`));
    const topic = await createTopic(request, "Pane attach, evicted", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner, ...others]);
    await seedProjectLayout(request, owner, ctx);
    for (const p of others) await seedProjectLayout(request, p, null);

    await page.clock.install();
    await fakeShell(page);
    const app = await proxyAppSocket(page);
    const watch = watchPage(page, ctx);
    try {
      await goToApp(page);
      await leaveBrowserInBackground(page, owner, ctx, watch);
      await expect.poll(() => watch.opensSince(0), { timeout: 15_000 }).toBeGreaterThan(0);
      const visitsFrom = Date.now();
      for (const p of others) {
        await bringTabForward(projectTab(page, p));
        await expect(projectTab(page, p)).toHaveAttribute("data-active", "true");
      }
      // The owner is now the fourth most recent hidden window: after the dwell
      // (4 s) and the eviction delay (1.5 s) its window, and the pane inside
      // it, are unmounted, and the pane's socket goes with them.
      await expect
        .poll(() => watch.closesSince(visitsFrom), { timeout: 20_000, message: "residency evicts the owner window and its pane socket" })
        .toBeGreaterThan(0);

      const url = "https://example.com/opened-by-the-agent";
      const forcedAt = await replayOpenPaneWithoutAttach(page, app, ctx, url);
      await expect
        .poll(() => watch.opensSince(forcedAt), { timeout: slackMs(PANE_WAIT_MS), message: "a pane socket attaches within the route's wait after force-open" })
        .toBeGreaterThan(0);
      await expect(projectTab(page, owner)).toHaveAttribute("data-active", "true");
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");

      const answer = await openPaneRoute(request, ctx, url);
      expect(answer.visible).toBe(true);
    } finally {
      await watch.attach();
    }
  });

  /**
   * The window of card f811bdae, held open on purpose: the pane's socket is
   * open and its `register_native_executor` is still on the wire when the tool
   * is called. The route counted the open socket as an attached pane and
   * navigated at once, so the navigation went to a headless context: a
   * Chromium launched for nothing, or `500 launch: Failed to launch chromium`
   * where there is none, and the pane left on its old page. The register frame
   * is released when the route's announce reaches the page, which is after the
   * route used to pick the headless side (no await sits between the two).
   */
  test("a call that lands between the pane socket's open and its registration navigates the pane", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const topic = await createTopic(request, "Pane attach, registration in flight", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner]);
    await seedProjectLayout(request, owner, ctx);

    await fakeShell(page);
    const executor = await proxyExecutorSocket(page, ctx, { holdRegistration: true });
    const url = "https://example.com/opened-while-registering";
    let announced = false;
    page.on("websocket", (ws) => {
      if (!APP_WS.test(ws.url())) return;
      ws.on("framereceived", (f) => {
        if (typeof f.payload === "string" && f.payload.includes('"browser:navigate"') && f.payload.includes(url)) announced = true;
      });
    });
    await goToApp(page);
    await bringTabForward(projectTab(page, owner));
    await expect
      .poll(() => executor.held(), { timeout: 15_000, message: "the pane socket is open and its registration held" })
      .toBe(true);

    const call = request.post(`${E2E_BASE}/api/topics/${ctx}/browser/open-pane`, { data: { url } });
    await expect.poll(() => announced, { timeout: 10_000, message: "the route announced the navigation to the page" }).toBe(true);
    executor.release();
    const res = await call;
    expect(res.status(), await res.text()).toBe(200);
    expect(((await res.json()) as { visible: boolean }).visible).toBe(true);
    expect(
      executor.ops().map((op) => [op.tool, op.args?.url]),
      "the navigation was delegated to the pane, not run on a headless context",
    ).toContainEqual(["browser_open", url]);
  });

  /**
   * The same hole on the user's side: a click on the project's browser in the
   * sidebar. It went through the same focus-only branch, plus a request to the
   * owner window that nobody hears when residency has evicted that window.
   */
  test("a sidebar click on the browser of an evicted project window shows it and attaches it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const others = [1, 2, 3, 4].map((i) => makeProject(`other${i}`));
    const topic = await createTopic(request, "Pane attach, sidebar evicted", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner, ...others]);
    await seedProjectLayout(request, owner, ctx);
    for (const p of others) await seedProjectLayout(request, p, null);

    await fakeShell(page);
    const watch = watchPage(page, ctx);
    try {
      await goToApp(page);
      await leaveBrowserInBackground(page, owner, ctx, watch);
      await expect.poll(() => watch.opensSince(0), { timeout: 15_000 }).toBeGreaterThan(0);
      const visitsFrom = Date.now();
      for (const p of others) {
        await bringTabForward(projectTab(page, p));
        await expect(projectTab(page, p)).toHaveAttribute("data-active", "true");
      }
      await expect
        .poll(() => watch.closesSince(visitsFrom), { timeout: 20_000, message: "residency evicts the owner window and its pane socket" })
        .toBeGreaterThan(0);

      const clickedAt = Date.now();
      await sidebarBrowserRow(page).click();
      await expect(projectTab(page, owner)).toHaveAttribute("data-active", "true");
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");
      await expect
        .poll(() => watch.opensSince(clickedAt), { timeout: slackMs(PANE_WAIT_MS), message: "the pane socket attaches after the click" })
        .toBeGreaterThan(0);
    } finally {
      await watch.attach();
    }
  });

  test("a sidebar click on the browser of a project window never mounted in this page shows it and attaches it", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const other = makeProject("other");
    const topic = await createTopic(request, "Pane attach, sidebar never mounted", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner, other]);
    await seedProjectLayout(request, owner, ctx);
    await seedProjectLayout(request, other, null);

    await fakeShell(page);
    const watch = watchPage(page, ctx);
    try {
      await goToApp(page);
      await leaveBrowserInBackground(page, owner, ctx, watch);
      await bringTabForward(projectTab(page, other));
      await expect(projectTab(page, other)).toHaveAttribute("data-active", "true");
      const reloadedAt = Date.now();
      await page.reload();
      await expect(projectTab(page, other)).toHaveAttribute("data-active", "true", { timeout: 15_000 });
      await expect(innerTab(page, `chat:${ctx}`), "the owner's window is not mounted").toHaveCount(0);

      const clickedAt = Date.now();
      await sidebarBrowserRow(page).click();
      await expect(projectTab(page, owner)).toHaveAttribute("data-active", "true");
      await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");
      await expect
        .poll(() => watch.opensSince(clickedAt), { timeout: slackMs(PANE_WAIT_MS), message: "the pane socket attaches after the click" })
        .toBeGreaterThan(0);
      expect(watch.opensSince(reloadedAt)).toBeGreaterThan(0);
    } finally {
      await watch.attach();
    }
  });

  /**
   * The restart of 24/09, played for real: the server goes down with SIGTERM
   * and comes back, and at boot its orphan cleanup strips the browser
   * tombstone of the topic (a chat's browser context IS its topic id). It was
   * the suspect of the card. Measured here, it does not unmount a live pane:
   * the pane socket reconnects by itself and the tool attaches through it.
   * This test keeps it that way.
   *
   * Nightly only, like `terminal-session-resume`, the other spec that restarts
   * the server: on the PR gate a restart in the middle of the suite would be
   * paid by whichever spec runs next.
   */
  test("a server restart whose boot strips the pane's browser tombstone leaves the live pane attached @nightly", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    const owner = makeProject("owner");
    const topic = await createTopic(request, "Pane attach, restart", { projectPath: owner });
    const ctx = topic.id;
    await seedProjectTabs(request, [owner]);
    await seedProjectLayout(request, owner, ctx);

    await fakeShell(page);
    const executor = await proxyExecutorSocket(page, ctx);
    const watch = watchPage(page, ctx);
    try {
      await goToApp(page);
      await bringTabForward(projectTab(page, owner));
      await expect.poll(() => watch.opensSince(0), { timeout: 15_000 }).toBeGreaterThan(0);

      // A tombstone for this context is on the server, as it was on 24/09 before
      // the restart. An old one: a close made on another device in the last five
      // minutes closes the page here too, which is not what this test is about.
      const put = await request.put(`${E2E_BASE}/api/ui-state/tombstones-browser`, {
        data: { entries: [{ id: ctx, ts: Date.now() - 6 * 60_000 }] },
        headers: { "X-Client-Id": "another-device" },
      });
      expect(put.ok()).toBeTruthy();
      const tombstoned = async () => JSON.stringify(await (await request.get(`${E2E_BASE}/api/ui-state/tombstones-browser`)).json()).includes(ctx);
      expect(await tombstoned(), "the tombstone is on the server before the restart").toBe(true);

      const boot = await restartTestServer();
      // The boot says how many rows it rewrote, not which: the row itself says
      // that the tombstone of this context is the one that went.
      expect(boot.join(""), "the boot cleanup ran and rewrote something").toMatch(/\[Startup\] ui_state orphan cleanup: rewrote [1-9]\d* row/);
      expect(await tombstoned(), "the boot cleanup took the tombstone away").toBe(false);
      // The pane socket reconnects by itself. Read in the new server's own log:
      // counting socket opens from here would race, the reconnect ladder can
      // land while the boot answers its first requests, before
      // `restartTestServer` returns. Its registration is NOT awaited: on 25/09
      // the tool was called 60 ms after the reconnect, before it, and covering
      // that gap is the route's job (card f811bdae).
      await expect
        .poll(() => boot.join(""), { timeout: 20_000, message: "the pane socket reconnects to the new server" })
        .toMatch(new RegExp(`\\[WS\\]\\[browser\\] Open: \\S+ -> ctx ${ctx}`));
      // The observation is where the navigation went: `visible` alone is true
      // on the headless side too, wherever a Chromium is installed (the CI
      // has one), so the op the pane received is what says the route waited
      // for its registration. No clock is added on top: the one delayed
      // unmount on the client is residency's, and it does not touch the only,
      // visible, project window of this test.
      const url = "https://example.com/after-restart";
      const answer = await openPaneRoute(request, ctx, url);
      expect(answer.visible).toBe(true);
      expect(
        executor.ops().map((op) => [op.tool, op.args?.url]),
        "the navigation was delegated to the pane, not run on a headless context",
      ).toContainEqual(["browser_open", url]);
      expect(watch.lines.filter((l) => l.includes("pane socket released")), "the pane was never unmounted").toEqual([]);
      // The client's trace of that call is in the server's log, where an
      // incident gets read afterwards (POST /api/client-trace).
      await expect
        .poll(() => boot.join(""), { timeout: 10_000, message: "the client's [pane-attach] lines reach the server log" })
        .toMatch(new RegExp(`\\[client-trace\\] \\S+ \\S+ pane-attach reuse existing pane .*browser:${ctx}`));
    } finally {
      await watch.attach();
    }
  });
});

/**
 * A terminal's browser keeps its terminal. `open_browser_pane` from a terminal
 * announces `browser:open-near-pane`, which opens `browser:term-<id>` beside the
 * terminal and records `terminal:<id>` as its spawner (the browser's jump back
 * to the terminal). When that announce attached nothing, the same route sends
 * force-open, and the hand-over used to pass the context id as the spawner,
 * overwriting `terminal:<id>` with `term-<id>`.
 *
 * Web shell here, with the browser socket answered by the page itself: what is
 * measured is the spawner record, and a real shell is what puts a terminal in
 * the project window.
 */
test.describe("open_browser_pane from a terminal", () => {
  test.describe.configure({ timeout: 90_000 });
  let topicId = "";
  let topicName = "";

  test.beforeAll(async ({ request }) => {
    ({ topicId, topicName } = await seedTerminalTopic(request, "pane-spawner"));
  });
  test.beforeEach(async ({ request }) => {
    await resetTerminalWorkspace(request, topicId);
  });
  test.afterAll(async ({ request }) => {
    await cleanupTerminalTopic(request, topicId);
  });

  test("force-open of a terminal's browser keeps the terminal as its spawner", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "BROWSER-CHAT-04" });
    await page.routeWebSocket(/\/ws\/browser\//, () => {});
    const app = await proxyAppSocket(page);
    const traces: string[] = [];
    page.on("console", (m) => { if (m.text().includes("[pane-attach]")) traces.push(m.text()); });

    await gotoTerminalProject(page, topicName);
    await openShellViaSidebar(page, new TerminalPage(page));
    const terminalPaneId = await page.locator('[role="tab"][data-pane-id^="terminal:"]').first().getAttribute("data-pane-id");
    expect(terminalPaneId).toBeTruthy();
    const ctx = `term-${terminalPaneId!.slice("terminal:".length)}`;

    app.send({ type: "browser:open-near-pane", paneId: terminalPaneId, contextId: ctx, url: "https://example.com/from-the-terminal" });
    await expect(innerTab(page, `browser:${ctx}`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => spawnerOf(page, ctx), { message: "open-near-pane records the terminal" }).toBe(terminalPaneId);

    app.send({ type: "browser:force-open", contextId: ctx, url: "https://example.com/forced" });
    await expect
      .poll(() => traces.some((t) => t.includes("force-open handed to this window")), { timeout: 10_000 })
      .toBe(true);
    expect(await spawnerOf(page, ctx), "the hand-over keeps the terminal as the spawner").toBe(terminalPaneId);
    await expect(innerTab(page, `browser:${ctx}`)).toHaveAttribute("data-active", "true");
  });
});
