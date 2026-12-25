/**
 * "WHO IS SPENDING" on the Dashboard's usage section (card 8cb978eb).
 *
 * The ranking itself is covered by `server/usage/top-sessions.test.ts`; this
 * spec seeds `/api/usage/top-sessions` at the network and checks what a person
 * sees at 375 and 1440 px: the rows in order, the model, where each runs, the
 * week share, the badge, and the write action posting to the server.
 *
 * Mutation: with the badge condition dropped from `TopSessionsSection`,
 * «only the dominating session carries the badge» is red.
 *
 * Video on: the recording is the proof.
 *
 * @covers USAGE-29
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { createTerminalSession, createTopic, deleteTerminalSession, deleteTopic } from "./helpers/api-fixtures";
import type { TopSession, TopSessionsResult } from "../../shared/top-sessions";
import { videoIfAllowed } from "./helpers/recording";

hermetic(test);
test.use({ video: videoIfAllowed("on") });
test.describe.configure({ timeout: 150_000 });

const session = (id: string, title: string, over: Partial<TopSession>): TopSession => ({
  id, title, origin: "desktop", cwd: "/work/acme", model: "claude-opus-4", points24h: 1000, weekShare: 0.2, avgContext: 200_000,
  openMs: 5 * 3_600_000, shareOfProject: 0.3, dominatesProject: false, hog: false, ...over,
});

const FIXTURE: TopSessionsResult = {
  generatedAt: new Date().toISOString(),
  sessions: [
    session("11111111-aaaa", "Landing page redesign", { weekShare: 0.76, origin: "desktop", openMs: 52 * 3_600_000, avgContext: 273_000, dominatesProject: true, hog: true }),
    session("22222222-bbbb", "Checkout payment fix", { origin: "cli", model: "claude-sonnet-4", weekShare: 0.1 }),
  ],
};

async function openDashboard(page: Page): Promise<void> {
  await goToApp(page);
  await expect.poll(() => page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "dashboard" } }));
    return document.querySelector('[data-testid="dashboard-pane"]') !== null;
  }), { timeout: 20_000 }).toBe(true);
}

for (const width of [375, 1440]) {
  test(`the section lists the heaviest sessions at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/usage/top-sessions", (route) => route.fulfill({ json: FIXTURE }));
    await openDashboard(page);
    const section = page.getByTestId("top-sessions");
    await expect(section).toBeVisible({ timeout: 30_000 });
    const rows = section.getByTestId("top-session-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("Landing page redesign");
    await expect(rows.first()).toContainText("76%");
    await expect(rows.first()).toContainText("opus");
    await expect(rows.first()).toContainText("273k");
    await expect(rows.first()).toContainText("2 g");
    await expect(rows.nth(1)).toContainText("sonnet");
    // only the dominating session carries the badge
    await expect(section.getByTestId("top-session-badge")).toHaveCount(1);
    await expect(rows.first().getByTestId("top-session-badge")).toBeVisible();
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await section.screenshot({ path: `test-results/top-sessions-${width}-${scheme}.png` });
    }
  });
}

test("«Open» goes to the chat that runs the session; a session living elsewhere offers its command instead", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chat = await createTopic(request, "Landing page redesign");
  try {
    const [mine, other] = FIXTURE.sessions;
    await page.route("**/api/usage/top-sessions", (route) => route.fulfill({ json: { ...FIXTURE, sessions: [{ ...mine, topicId: chat.id }, other] } }));
    await openDashboard(page);
    const rows = page.getByTestId("top-session-row");
    await expect(rows.nth(1).getByTestId("top-session-open")).toHaveText("Copia comando", { timeout: 30_000 });
    await expect(rows.first().getByTestId("top-session-open")).toHaveText("Apri");
    await rows.first().getByTestId("top-session-open").getByRole("button").click();
    await expect(page.locator(`[data-pane-id="${chat.id}"]`).first()).toBeVisible({ timeout: 15_000 });
  } finally {
    await deleteTopic(request, chat.id).catch(() => {});
  }
});

test("«Open» goes to the terminal that runs the session, when no chat does", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // A real terminal of the server. Only the id of the CLI session it runs is
  // written into the list on its way to the page (both roads it travels):
  // whether the Claude CLI starts is a fact of the machine, not of this list.
  const terminal = await createTerminalSession(request, { name: "Landing page redesign" });
  const running = (rows: Array<{ id: string }>) => rows.map((r) => (r.id === terminal.id ? { ...r, claudeSessionId: FIXTURE.sessions[0]!.id } : r));
  try {
    await page.route("**/api/terminal/sessions", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      await route.fulfill({ response, json: running(await response.json()) });
    });
    await page.routeWebSocket(/\/ws(?:\?|$)/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        const text = String(message);
        if (!text.includes('"type":"terminal:sessions"')) return ws.send(message);
        const frame = JSON.parse(text);
        ws.send(JSON.stringify({ ...frame, sessions: running(frame.sessions) }));
      });
    });
    await page.route("**/api/usage/top-sessions", (route) => route.fulfill({ json: FIXTURE }));
    await openDashboard(page);
    const rows = page.getByTestId("top-session-row");
    const tab = page.locator(`[data-pane-id="terminal:${terminal.id}"]`);
    await expect(rows.first().getByTestId("top-session-open")).toHaveText("Apri", { timeout: 30_000 });
    await expect(rows.nth(1).getByTestId("top-session-open")).toHaveText("Copia comando");
    await expect(tab).toHaveCount(0);
    await rows.first().getByTestId("top-session-open").getByRole("button").click();
    await expect(tab.first()).toBeVisible({ timeout: 15_000 });
  } finally {
    await deleteTerminalSession(request, terminal.id).catch(() => {});
  }
});

test("Write posts the message to the listed session", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/usage/top-sessions", (route) => route.fulfill({ json: FIXTURE }));
  let posted: { sessionId?: string; text?: string } | null = null;
  await page.route("**/api/usage/top-sessions/send", async (route) => {
    posted = route.request().postDataJSON();
    await route.fulfill({ json: { ok: true } });
  });
  await openDashboard(page);
  const row = page.getByTestId("top-session-row").first();
  await row.getByTestId("top-session-write").getByRole("button").click();
  await row.getByTestId("top-session-input").locator("input").fill("please stop");
  await row.getByRole("button", { name: /send|invia/i }).click();
  await expect.poll(() => posted).toEqual({ sessionId: "11111111-aaaa", text: "please stop" });
});
