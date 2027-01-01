import { expect, test } from "@playwright/test";
import { execFileSync } from "child_process";
import { join } from "path";
import { showPhoneBar } from "./helpers/phone-column";
import { goToApp } from "./helpers";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { E2E_DATA_DIR } from "./helpers/test-server";
import { openSettingsFromMenu } from "./helpers/user-menu";
import { openSystemPart } from "./helpers/open-perf-panel";
import { hermetic } from "./fixtures/hermetic";

hermetic(test);

/**
 * LIVE TERMINALS — every terminal running on the Mac, Topics or not, in one
 * part of the System page: listed, screen-readable, writable.
 *
 * The "outside" terminal here is a REAL tmux session, on the socket the
 * test server uses instead of the user's (`TOPICS_TMUX_SOCKET`,
 * testServerEnv). No fakes: proof that writing landed comes from
 * tmux itself, read here rather than from the UI.
 *
 * @covers LIVETERM-01, LIVETERM-02, LIVETERM-03
 */

const SOCK = join(E2E_DATA_DIR, "tmux.sock");
const SESSION = "e2e-live";
const tmux = (...args: string[]) => execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf8" });

test.describe.serial("Terminali vivi", () => {
  let chatId: string | null = null;
  let paneId = "";

  test.beforeAll(async ({ request }) => {
    try { tmux("kill-server"); } catch { /* no server: the wanted state */ }
    // Bare `sh`: a predictable prompt, none of the user's rc files.
    tmux("new-session", "-d", "-s", SESSION, "-x", "100", "-y", "20", "env", "PS1=$ ", "sh");
    paneId = tmux("list-panes", "-t", SESSION, "-F", "#{pane_id}").trim();
    const chat = await createTopic(request, `E2E-LiveTerminals ${Date.now()}`);
    chatId = chat.id;
  });

  test.afterAll(async ({ request }) => {
    try { tmux("kill-server"); } catch { /* already off */ }
    if (chatId) await deleteTopic(request, chatId);
  });

  test("LIVETERM-01: menu utente → Sistema → Terminali vivi mostra il pane tmux, il suo schermo, e ci si scrive", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LIVETERM-01" });
    await resetPaneStore(request, [chatId!]);
    await goToApp(page);

    // The user menu, its System page, then the «live terminals» part.
    const part = await openSystemPart(page, "terminals");
    const group = part.getByTestId("live-terminals-group-tmux");
    const row = group.getByTestId(`live-terminals-row-tmux:${paneId}`);
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(row).toContainText(`${SESSION}:0.0`);

    await row.click();
    const peek = page.getByTestId("live-terminals-peek");
    await expect(peek).toBeVisible();
    await expect(peek.getByTestId("live-terminals-screen")).toContainText("$", { timeout: 10_000 });

    const marker = `ciao-${Date.now()}`;
    await peek.getByTestId("live-terminals-input").fill(`echo ${marker}`);
    await peek.getByTestId("live-terminals-input").press("Enter");

    // Really arrived: tmux ran the command (command line + output line).
    await expect.poll(() => tmux("capture-pane", "-p", "-t", paneId).split(marker).length - 1, { timeout: 10_000 }).toBe(2);
    // And the UI reflects it, with nothing reopened.
    await expect(peek.getByTestId("live-terminals-screen")).toContainText(`\n${marker}`, { timeout: 10_000 });
    await expect(peek.getByTestId("live-terminals-input")).toHaveValue("");
  });

  test("LIVETERM-02: a stored «off» of the old switch changes nothing, and the switch is gone", async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "LIVETERM-02" });
    await resetPaneStore(request, [chatId!]);
    const before = await (await request.get("/api/ui-state/settings")).json() as { value?: Record<string, unknown> } | Record<string, unknown> | null;
    const stored = (before && "value" in before ? before.value : before) as Record<string, unknown> | null;
    await request.put("/api/ui-state/settings", { data: { ...(stored ?? {}), showLiveTerminals: false } });
    try {
      await goToApp(page);
      const column = await openSettingsFromMenu(page, "view");
      await expect(column.getByTestId("settings-boardRow")).toBeVisible();
      await expect(column.getByTestId("settings-liveTerminals")).toHaveCount(0);
      const part = await openSystemPart(page, "terminals");
      await expect(part.getByTestId(`live-terminals-row-tmux:${paneId}`)).toBeVisible({ timeout: 10_000 });
    } finally {
      await request.put("/api/ui-state/settings", { data: stored ?? {} });
    }
  });

  test("LIVETERM-04: on the phone they are in the System page, two taps from the Topics menu", async ({ browser, request }) => {
    test.info().annotations.push({ type: "spec", description: "LIVETERM-01" });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await resetPaneStore(request, [chatId!]);
      await goToApp(page);
      await showPhoneBar(page);
      await page.getByTestId("mobile-chrome-profile").tap();
      const tools = page.getByTestId("profile-home-tools");
      await expect(tools).toBeVisible();
      await tools.getByTestId("sidebar-topics-menu").tap();
      await page.getByTestId("menu-system-status").tap();
      await page.getByTestId("settings-system-jump-terminals").tap();
      await expect(page.locator('[data-setting="terminals"]').getByTestId(`live-terminals-row-tmux:${paneId}`)).toBeVisible({ timeout: 10_000 });
    } finally {
      await ctx.close();
    }
  });

  test("LIVETERM-03: l'API che usano gli agenti elenca, legge e scrive; un id storto non arriva a tmux", async ({ request }) => {
    test.info().annotations.push({ type: "spec", description: "LIVETERM-03" });
    const list = await (await request.get("/api/live-terminals?fresh=1")).json() as { terminals: Array<{ id: string; source: string; command: string | null }> };
    const t = list.terminals.find((x) => x.id === `tmux:${paneId}`);
    expect(t?.source).toBe("tmux");
    expect(t?.command).toBe("sh");

    const id = encodeURIComponent(`tmux:${paneId}`);
    const marker = `api-${Date.now()}`;
    const sent = await request.post(`/api/live-terminals/${id}/send`, { data: { text: `echo ${marker}` } });
    expect(sent.status()).toBe(200);
    await expect.poll(async () => ((await (await request.get(`/api/live-terminals/${id}/screen`)).json()) as { text: string }).text.split(marker).length - 1, { timeout: 10_000 }).toBe(2);

    const bad = await request.post(`/api/live-terminals/${encodeURIComponent("tmux:-t")}/send`, { data: { text: "x" } });
    expect(bad.status()).toBe(404);
  });
});
