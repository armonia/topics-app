import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { E2E_BASE, daemonAuthHeaders } from "./helpers/test-server";
import { createTopic, deleteTopic, waitForTopicVisible, closeAllBrowserContexts } from "./helpers/api-fixtures";
import { hermetic } from "./fixtures/hermetic";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);

// request_login on a 1440 px window: the login tab opens, the topic pops out
// into a detached window above the main one, and the history gets a notice
// that links to the topic. The clip is the proof of the window appearing.
test.use({ viewport: { width: 1440, height: 900 }, video: videoIfAllowed({ mode: "on", size: { width: 1440, height: 900 } }) });

test("request_login raises a detached window and records a linked notice", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "BROWSER-LOGIN-01" });
  const topic = await createTopic(request, "Login request");
  try {
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);

    const loginWindow = page.waitForEvent("popup");
    const opened = await request.post(`${E2E_BASE}/api/topics/${topic.id}/browser/open-pane`, {
      data: { url: "https://example.com/login", name: "Login" },
      ignoreHTTPSErrors: true,
    });
    expect(opened.ok()).toBeTruthy();
    const { contextId } = (await opened.json()) as { contextId: string };

    // focus-pane is an agent route: it answers 401 without the daemon token,
    // which is what request_login sends.
    const focused = await request.post(`${E2E_BASE}/api/topics/${topic.id}/browser/focus-pane`, {
      data: { contextId, loginRequest: true, detached: true },
      headers: daemonAuthHeaders(),
      ignoreHTTPSErrors: true,
    });
    expect(focused.ok()).toBeTruthy();

    // Detached window: a second page that carries this topic.
    expect((await loginWindow).url()).toContain(`topics=${topic.id}`);

    // Notice: one history row, clickable to the topic.
    await expect.poll(async () => {
      const res = await request.get(`${E2E_BASE}/api/notifications?limit=20`, { ignoreHTTPSErrors: true });
      const { rows } = (await res.json()) as { rows: Array<{ title: string; targetId: string | null }> };
      return rows.some((r) => r.title.startsWith("Sign-in needed") && r.targetId === topic.id);
    }).toBe(true);
  } finally {
    await closeAllBrowserContexts(request);
    await deleteTopic(request, topic.id);
  }
});

// Card 92de2897: repeated request_login calls opened 1+1+2+4 detached windows.
// With the app open, a second detached request for the same topic raises the
// window already open instead of opening another; login-done frees the topic,
// so its next login may detach again. (Reattaching the window to the main one is
// Tauri-only: the browser has no window_reattach, so that half is covered by
// tests/unit/login-detached-window.test.ts.)
test("a repeated request_login opens no second detached window; login-done frees the topic", async ({ page, request }) => {
  test.info().annotations.push({ type: "spec", description: "BROWSER-LOGIN-01" });
  const topic = await createTopic(request, "Login request twice");
  const popups: string[] = [];
  page.on("popup", (p) => popups.push(p.url()));
  try {
    await goToApp(page);
    await waitForTopicVisible(page, topic.id);

    const opened = await request.post(`${E2E_BASE}/api/topics/${topic.id}/browser/open-pane`, {
      data: { url: `${E2E_BASE}/login-wall`, name: "Login" },
      ignoreHTTPSErrors: true,
    });
    expect(opened.ok(), await opened.text()).toBeTruthy();
    const { contextId } = (await opened.json()) as { contextId: string };
    const focus = () =>
      request.post(`${E2E_BASE}/api/topics/${topic.id}/browser/focus-pane`, {
        data: { contextId, loginRequest: true, detached: true },
        headers: daemonAuthHeaders(),
        ignoreHTTPSErrors: true,
      });

    expect((await focus()).ok()).toBeTruthy();
    await expect.poll(() => popups.length).toBe(1);
    await page.screenshot({ path: test.info().outputPath("login-detached-one-window.png") });

    // The same topic again, twice: still the one window.
    expect((await focus()).ok()).toBeTruthy();
    expect((await focus()).ok()).toBeTruthy();
    // No second window may appear within 1.5 s of the repeats.
    expect(await page.waitForEvent("popup", { timeout: 1500 }).then(() => "popup", () => "none")).toBe("none");
    expect(popups.length).toBe(1);

    // The wait ended: the server asks the main window to take the topic back.
    const done = await request.post(`${E2E_BASE}/api/topics/${topic.id}/browser/login-done`, {
      data: { contextId, reason: "logged_in" },
      headers: daemonAuthHeaders(),
      ignoreHTTPSErrors: true,
    });
    expect(done.status(), await done.text()).toBe(200);
    expect((await done.json()) as { reattach: boolean }).toMatchObject({ reattach: true });
    await page.screenshot({ path: test.info().outputPath("login-done-reattach.png") });
  } finally {
    await closeAllBrowserContexts(request);
    await deleteTopic(request, topic.id);
  }
});
