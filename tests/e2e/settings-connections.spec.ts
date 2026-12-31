/**
 * «CONNECTIONS» ON THE SETTINGS PAGE (openspec settings, SETPAGE-12): the list,
 * the detail of the chosen one, and on a narrow page the way back.
 *
 * @covers SETPAGE-12
 */
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { json, measureSection, openPlace, WIDTHS } from "./helpers/settings-section";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });

async function stage(page: Page, options: { servers?: number; broken?: boolean } = {}) {
  const state = {
    broken: options.broken ?? false,
    parked: false,
    grants: [{ pattern: "mcp__gruppo-1__read", createdAt: Date.now() }],
    files: [] as string[],
    rules: [{ id: "m1", mailbox: "posta@example.com", position: 1, name: "Fatture di Anna Prova", condition: { from: "anna@example.com" }, actions: [{ kind: "alert" }], stop: false, enabled: true, createdAt: "2027-01-01" }],
  };
  const names = Array.from({ length: options.servers ?? 2 }, (_, i) => `gruppo-${i + 1}`);
  await page.route("**/api/agent-tools", (route) => state.broken
    ? route.fulfill(json({ error: "boom" }, 500))
    : route.fulfill(json({
      mcp: names.map((name, i) => ({ name, state: i === 0 && state.parked ? "parked" : "active", transport: "stdio", toolCount: 3, source: "~/.prova.json", parkedByUser: i === 0 && state.parked, agents: [], tokens: null })),
      skills: [], clis: [], agents: [], tokenWeight: { alwaysOn: 0, onDemand: 0 },
      sources: state.files.map((label) => ({ kind: "mcp", label, found: true, extra: true })),
    })));
  await page.route("**/api/agent-tools/settings", (route) => {
    const body = route.request().postDataJSON() as { park?: string; mount?: string; extraMcpFiles?: string[] };
    if (body.park) state.parked = true;
    if (body.mount) state.parked = false;
    if (body.extraMcpFiles) state.files = body.extraMcpFiles;
    return route.fulfill(json({ ok: true }));
  });
  await page.route("**/api/mcp/fleet**", (route) => route.fulfill(json({ enabled: true, mounted: true, mounting: false, servers: [{ name: "gruppo-1", transport: "stdio", state: "ready", tools: ["read", "write"], skills: [] }] })));
  await page.route("**/api/tool-sources", (route) => route.fulfill(json({ windowDays: 30, sessionsTotal: 20, scanPending: 0, measuredSession: null, settingsInvalid: false, sources: [{ id: "server:gruppo-1", kind: "server", label: "gruppo-1", tokens: null, sessions: 8 }] })));
  await page.route("**/api/tool-grants**", (route) => {
    if (route.request().method() === "DELETE") state.grants = [];
    return route.fulfill(json({ ok: true, grants: state.grants }));
  });
  await page.route("**/api/mail-rules**", (route) => {
    const request = route.request();
    if (request.url().endsWith("/actions")) return route.fulfill(json({ actions: [] }));
    if (request.method() === "PATCH") {
      state.rules = [{ ...state.rules[0]!, enabled: (request.postDataJSON() as { enabled: boolean }).enabled }];
      return route.fulfill(json(state.rules[0]));
    }
    return route.fulfill(json({ rules: state.rules, mailboxes: [{ name: "posta@example.com", canDraft: true, hasModel: true }] }));
  });
  await page.route("**/api/calendar/probe", (route) => route.fulfill(json({ ok: true, name: "Calendario di prova", events: 3 })));
  return state;
}

test("SETPAGE-12a: a server is switched off and on, its grant taken back, a file added", async ({ page }) => {
  const state = await stage(page);
  await goToApp(page);
  await openPlace(page, "connections/mcpServers");
  await page.getByTestId("connection-item-server:gruppo-1").click();
  await expect(page.getByTestId("settings-mcp-usage")).toContainText("8");
  await expect(page.getByTestId("settings-mcp-tools")).toContainText("write");
  await page.getByTestId("settings-mcp-switch").click();
  await expect(page.getByTestId("settings-mcp-gruppo-1")).toHaveAttribute("data-state", "parked");
  expect(state.parked).toBe(true);
  await page.getByTestId("settings-mcp-switch").click();
  await expect(page.getByTestId("settings-mcp-gruppo-1")).toHaveAttribute("data-state", "active");

  await page.getByTestId("tool-grant-revoke-mcp__gruppo-1__read").click();
  await expect(page.getByTestId("tool-grant-mcp__gruppo-1__read")).toHaveCount(0);

  await page.getByTestId("settings-mcp-add").click();
  await page.getByTestId("agent-tools-add-mcp-input").fill("~/altro.json");
  await page.getByTestId("settings-mcp-add-confirm").click();
  await expect(page.getByTestId("settings-mcp-files")).toContainText("~/altro.json");
  expect(state.files).toEqual(["~/altro.json"]);
});

test("SETPAGE-12b: the calendar and the mail open by address; a rule is switched off", async ({ page }) => {
  const state = await stage(page);
  await goToApp(page);
  await openPlace(page, "connections/calendar");
  await page.getByTestId("calendar-feed-url").fill("https://example.com/prova.ics");
  await page.getByTestId("calendar-test").click();
  await expect(page.getByTestId("calendar-probe")).toContainText("Calendario di prova");

  await openPlace(page, "connections/mailRules");
  await page.getByTestId("settings-mail-switch").click();
  await expect(page.getByTestId("mail-rule")).toHaveAttribute("data-enabled", "false");
  expect(state.rules[0]!.enabled).toBe(false);
});

test("SETPAGE-12c: on a phone the list, then the detail, then back", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stage(page, { servers: 30 });
  await goToApp(page);
  await openPlace(page, "connections/mcpServers");
  await expect(page.getByTestId("connection-detail")).toBeHidden();
  await page.getByTestId("connection-item-server:gruppo-2").click();
  await expect(page.getByTestId("settings-mcp-gruppo-2")).toBeVisible();
  await page.getByTestId("connection-back").click();
  await expect(page.getByTestId("connection-item-server:gruppo-30")).toBeVisible();
  await openPlace(page, "connections/calendar");
  await expect(page.getByTestId("settings-calendar")).toBeVisible();
});

test("SETPAGE-12d: no server says how to add one, an unread list offers Retry", async ({ page }) => {
  const state = await stage(page, { servers: 0, broken: true });
  await goToApp(page);
  await openPlace(page, "connections/mcpServers");
  await expect(page.getByTestId("settings-mcp-retry")).toBeVisible();
  state.broken = false;
  await page.getByTestId("settings-mcp-retry").click();
  await expect(page.getByTestId("settings-mcp-empty")).toBeVisible();
});

for (const [width, height] of WIDTHS) {
  test(`SETPAGE-12e: at ${width} nothing scrolls sideways and axe finds nothing`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    await stage(page);
    await goToApp(page);
    await measureSection(page, "connections", width, async () => {
      await expect(page.getByTestId("connection-item-server:gruppo-1")).toBeVisible();
    });
  });
}
