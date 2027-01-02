/**
 * THE SESSION PROFILE PILL (card 2e4d42e3).
 *
 * The composer row carries one control for how a chat answers: a pill that
 * names the model, and shows effort and Fast only when the chat departs from
 * its default profile. A click opens one opaque panel with four sections
 * (model, effort, Fast, delegate) and the Topics routing band at its foot.
 *
 * @covers SPROF-01, SPROF-02, SPROF-03, SPROF-04
 */
import { expect, test, type APIRequestContext, type Page, type TestInfo } from "@playwright/test";
import { goToApp, openTopic } from "./helpers";
import { createTopic, deleteTopic, patchTopic, resetPaneStore } from "./helpers/api-fixtures";
import { mkdirSync } from "node:fs";
import { canonicalTmpDir, removeTmpDir } from "./helpers/file-project";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";
import { unfoldProfile } from "./helpers/profile-panel";
import type { ProvidersSnapshot, ProviderSnapshotEntry } from "../../shared/types";
import { videoIfAllowed } from "./helpers/recording";
import { clickModel, modelDoor } from "./helpers/chat-work";
import ENTRY_IT from "../../client/src/lib/i18n-it";
import LIVE_IT from "../../client/src/lib/i18n-live-it";

/** The words of the start and the ones that come with the composer. */
const IT = { ...ENTRY_IT, ...LIVE_IT };

hermetic(test);
test.use({ video: videoIfAllowed("on") });

const at = new Date().toISOString();
const CLAUDE_CODE_IDS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5", "claude-opus-4-8"];
const row = (name: string, label: string, models: string[], extra: Partial<ProviderSnapshotEntry> = {}): ProviderSnapshotEntry =>
  ({ name, label, status: "ready", isDefault: false, models, capabilities: ["coding-tasks"], requirements: [], fetchedAt: at, ...extra });

// Fast is servable (no reason) so its section is drawn; same declaration as
// chat-fast-mode.spec.ts, on both the GET and the WS frame.
const SNAPSHOT = {
  generatedAt: at,
  defaultProvider: "claude-code",
  providers: [
    row("claude-code", "Claude Code", CLAUDE_CODE_IDS, {
      isDefault: true,
      modelInfo: Object.fromEntries(CLAUDE_CODE_IDS.map((id) => [id, { generation: id === "claude-opus-4-8" ? "older" : "current" }])),
      fastMode: { state: "off", reason: null, costMultiplier: 2 },
    } as Partial<ProviderSnapshotEntry>),
    row("codex", "Codex", ["gpt-6.1-sol"], { modelInfo: { "gpt-6.1-sol": { label: "GPT-6.1-Sol", generation: "current" } } }),
  ],
} as ProvidersSnapshot;

async function mockSnapshot(page: Page, snapshot: ProvidersSnapshot = SNAPSHOT) {
  await page.route("**/api/providers/snapshot", (route) => route.fulfill({ json: snapshot }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => socket.send(typeof message === "string" && message.includes('"providers:snapshot"')
      ? JSON.stringify({ type: "providers:snapshot", snapshot }) : message));
    socket.onMessage((message) => server.send(message));
  });
}

let topicId = "";
let topicName = "";

test.beforeAll(async ({ request }) => {
  topicName = `Session profile ${Date.now()}`;
  topicId = (await createTopic(request, topicName)).id;
});
test.afterAll(async ({ request }) => {
  if (topicId) await deleteTopic(request, topicId);
});

async function openChat(page: Page, request: APIRequestContext, id = topicId, name = topicName, byUrl = false) {
  await resetPaneStore(request, [id]);
  await mockSnapshot(page);
  if (byUrl) {
    // A topic inside a project is not a row of the flat timeline: open it by its link.
    await page.goto(`/?topic=${id}`);
  } else {
    await goToApp(page);
    await page.keyboard.press("Escape");
    await openTopic(page, new RegExp(name));
  }
  const pill = page.getByTestId("session-profile-pill");
  await modelDoor(page).waitFor({ state: "visible", timeout: 10_000 });
  return pill;
}

async function openPanel(page: Page) {
  const pill = page.getByTestId("session-profile-pill");
  if ((await pill.getAttribute("aria-expanded")) !== "true") await clickModel(page);
  const panel = page.getByTestId("session-profile-panel");
  await panel.waitFor({ state: "visible", timeout: 10_000 });
  // With little room the profile sections fold under one row: open it.
  await unfoldProfile(page);
  return panel;
}

/** A tier that is not the default one, read from the panel itself. */
async function nonDefaultTier(page: Page) {
  const panel = await openPanel(page);
  for (const tier of ["low", "max", "medium"]) {
    if ((await panel.getByTestId(`session-profile-effort-${tier}`).getAttribute("data-default")) !== "true") return tier;
  }
  throw new Error("no non-default tier");
}

async function shotRow(page: Page, info: TestInfo, width: number) {
  const path = info.outputPath(`composer-row-${width}.png`);
  await page.getByTestId("composer-row").screenshot({ path });
  await info.attach(`composer-row-${width}`, { path, contentType: "image/png" });
}

test.describe("session profile pill", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test.beforeEach(async ({ request }) => {
    await patchTopic(request, topicId, { provider: "claude-code", model: null, effort: null, fastMode: false });
  });

  test("(a) a chat on its default profile shows the model only; effort and Fast appear when it departs", async ({ page, request }) => {
    const pill = await openChat(page, request);
    await expect(pill.getByTestId("session-profile-pill-label")).not.toHaveText(/Automatico|Automatic|·/);
    await expect(pill.getByTestId("session-profile-pill-effort")).toHaveCount(0);
    await expect(pill.getByTestId("session-profile-pill-fast")).toHaveCount(0);
    await expect(pill).not.toHaveAttribute("data-effort", /.+/);
    await expect(pill).not.toHaveAttribute("data-fast", /.+/);

    const tier = await nonDefaultTier(page);
    const panel = await openPanel(page);
    await panel.getByTestId(`session-profile-effort-${tier}`).click();
    const fast = panel.getByTestId("session-profile-fast");
    // The global default may already have Fast on: only a departure marks the pill.
    const fastWasOn = (await fast.getAttribute("aria-checked")) === "true";
    if (!fastWasOn) await fast.click();
    await page.keyboard.press("Escape");

    await expect(pill.getByTestId("session-profile-pill-effort")).toHaveText(IT[`effort.${tier}`]!);
    await expect(pill).toHaveAttribute("data-effort", tier);
    if (!fastWasOn) {
      await expect(pill.getByTestId("session-profile-pill-fast")).toBeVisible();
      await expect(pill).toHaveAttribute("data-fast", "true");
    }
  });

  test("(b) the panel has the four sections and the routing band is its last visible child", async ({ page, request }) => {
    await openChat(page, request);
    const panel = await openPanel(page);
    for (const section of ["model", "effort", "fast", "delegate"]) {
      await expect(panel.getByTestId(`session-profile-section-${section}`)).toBeVisible();
    }
    const band = panel.getByTestId("model-selector-routing");
    await expect(band).toBeVisible();
    // Last in document order AND lowest on screen among the visible controls.
    const order = await panel.evaluate((root) => {
      const band = root.querySelector('[data-testid="model-selector-routing"]')!;
      const visible = [...root.querySelectorAll<HTMLElement>("[data-testid]")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && !band.contains(el) && el !== band && !el.contains(band);
      });
      const after = visible.filter((el) => band.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
      const bandTop = band.getBoundingClientRect().top;
      const below = visible.filter((el) => el.getBoundingClientRect().top > bandTop + 0.5);
      return { after: after.map((el) => el.dataset.testid), below: below.map((el) => el.dataset.testid) };
    });
    expect(order.after, "nothing visible after the routing band").toEqual([]);
    expect(order.below, "nothing visible below the routing band").toEqual([]);
    const sections = await panel.evaluate((root) =>
      ["model", "effort", "fast", "delegate"].map((s) => root.querySelector(`[data-testid="session-profile-section-${s}"]`)!.getBoundingClientRect().top));
    expect([...sections].sort((x, y) => x - y)).toEqual(sections);
  });

  test("(h) with little room the profile folds under one row, and opens in place", async ({ page, request }) => {
    await openChat(page, request);
    const pill = page.getByTestId("session-profile-pill");
    await clickModel(page);
    const panel = page.getByTestId("session-profile-panel");
    await panel.waitFor({ state: "visible", timeout: 10_000 });
    // Read with the panel open: before, an empty chat may still be settling its field in the middle.
    const room = await pill.evaluate((el) => { const r = el.getBoundingClientRect(); return Math.max(r.top, window.innerHeight - r.bottom); });
    const more = panel.getByTestId("session-profile-more");
    if (room >= 560) {
      await expect(more).toHaveCount(0);
      await expect(panel.getByTestId("session-profile-section-effort")).toBeVisible();
      return;
    }
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(panel.getByTestId("session-profile-section-effort")).toHaveCount(0);
    await more.click();
    for (const section of ["effort", "fast", "delegate"]) await expect(panel.getByTestId(`session-profile-section-${section}`)).toBeVisible();
  });

  test("(c) the panel background is opaque", async ({ page, request }) => {
    await openChat(page, request);
    const panel = await openPanel(page);
    const alpha = await panel.evaluate((el) => {
      const bg = getComputedStyle(el).backgroundColor.trim();
      // rgb(r, g, b) | rgba(r, g, b, a) | rgb(r g b / a) | color(srgb r g b / a)
      const slash = /\/\s*([\d.]+%?)\s*\)$/.exec(bg);
      if (slash) return slash[1].endsWith("%") ? parseFloat(slash[1]) / 100 : parseFloat(slash[1]);
      const alphaMatch = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/.exec(bg);
      if (alphaMatch) return parseFloat(alphaMatch[1]);
      if (/^(rgb|color)\(/.test(bg)) return 1;
      return bg === "transparent" ? 0 : NaN;
    });
    expect(alpha).toBe(1);
  });

  test("(d) one check, on the row of the model in use", async ({ page, request }) => {
    const pill = await openChat(page, request);
    const inUse = await pill.getAttribute("data-model");
    expect(inUse, "the pill names a model in use").toBeTruthy();
    const panel = await openPanel(page);
    const check = panel.getByTestId("session-profile-model-check");
    await expect(check).toHaveCount(1);
    await expect(check).toBeVisible();
    const rowModel = await check.evaluate((el) => el.closest<HTMLElement>('[data-testid="model-row"]')?.dataset.model ?? null);
    expect(rowModel).toBe(inUse);
    // On the default the check is on the model, not on «Automatico».
    await expect(panel.getByTestId("model-row-automatic").getByTestId("session-profile-model-check")).toHaveCount(0);
  });

  test("(g) flow: change model, change effort, turn Fast on, close", async ({ page, request }) => {
    const pill = await openChat(page, request);
    let panel = await openPanel(page);
    await panel.locator('[data-testid="model-row"][data-model="claude-sonnet-5-5"]').click();
    await expect(pill).toHaveAttribute("data-model", "claude-sonnet-5-5");

    const tier = await nonDefaultTier(page);
    panel = await openPanel(page);
    await panel.getByTestId(`session-profile-effort-${tier}`).click();
    await expect(panel.getByTestId(`session-profile-effort-${tier}`)).toHaveAttribute("aria-pressed", "true");
    const fast = panel.getByTestId("session-profile-fast");
    if ((await fast.getAttribute("aria-checked")) !== "true") await fast.click();
    await expect(fast).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);

    await expect.poll(async () => {
      const topic = (await (await request.get(`${E2E_BASE}/api/topics`)).json()).topics[topicId];
      return [topic.model, topic.effort, topic.fastMode];
    }, { timeout: 10_000 }).toEqual(["claude-sonnet-5-5", tier, true]);
  });
});

for (const width of [360, 768, 1440] as const) {
  test.describe(`composer row at ${width}`, () => {
    test.use({ viewport: { width, height: 900 } });

    test(`(e) every control sits inside the row at ${width}px`, async ({ page, request }, testInfo) => {
      await patchTopic(request, topicId, { provider: "claude-code", model: "claude-opus-5-5", effort: "max", fastMode: true });
      await openChat(page, request);
      const controlsRow = page.getByTestId("composer-row");
      await expect(controlsRow).toBeVisible();
      await shotRow(page, testInfo, width);
      const m = await controlsRow.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const out = [...el.children].map((c) => {
          const r = c.getBoundingClientRect();
          return { id: (c as HTMLElement).dataset.testid ?? c.tagName, w: r.width, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        }).filter((k) => k.w > 0);
        return { box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, kids: out, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
      });
      for (const k of m.kids) {
        expect(k.left, `${k.id} left`).toBeGreaterThanOrEqual(m.box.left - 0.5);
        expect(k.right, `${k.id} right`).toBeLessThanOrEqual(m.box.right + 0.5);
        expect(k.top, `${k.id} top`).toBeGreaterThanOrEqual(m.box.top - 0.5);
        expect(k.bottom, `${k.id} bottom`).toBeLessThanOrEqual(m.box.bottom + 0.5);
      }
      expect(m.scrollWidth, "row must not overflow sideways").toBeLessThanOrEqual(m.clientWidth + 1);
    });
  });
}

test.describe("project defaults", () => {
  const PROJECT_PATH = canonicalTmpDir("e2e-session-profile");
  let projectId = "";
  let childId = "";
  const childName = `Session profile child ${Date.now()}`;

  test.afterAll(async ({ request }) => {
    if (childId) await deleteTopic(request, childId);
    if (projectId) await request.delete(`${E2E_BASE}/api/projects/${projectId}`).catch(() => {});
    removeTmpDir(PROJECT_PATH);
  });

  test("(f) a new topic in a project starts on the project's model and follows its effort", async ({ page, request }) => {
    mkdirSync(PROJECT_PATH, { recursive: true });
    const created = await request.post(`${E2E_BASE}/api/projects`, { data: { name: `e2e-session-profile-${Date.now()}`, path: PROJECT_PATH } });
    expect(created.ok(), "the test project must be created").toBeTruthy();
    projectId = ((await created.json()) as { id: string }).id;

    // A model other than the provider's first one, and an explicit effort.
    const put = await request.put(`${E2E_BASE}/api/projects/${projectId}/session-defaults`, {
      data: { provider: "claude-code", model: "claude-haiku-4-5", effort: "low" },
    });
    expect(put.ok(), "PUT session-defaults").toBeTruthy();

    childId = (await createTopic(request, childName, { projectPath: PROJECT_PATH })).id;
    const pill = await openChat(page, request, childId, childName, true);
    await expect(pill).toHaveAttribute("data-model", "claude-haiku-4-5", { timeout: 10_000 });
    // The effort equals the project's default: the chat follows it, the pill says nothing.
    await expect(pill.getByTestId("session-profile-pill-effort")).toHaveCount(0);
    await expect(pill).not.toHaveAttribute("data-effort", /.+/);
    const panel = await openPanel(page);
    await expect(panel.getByTestId("session-profile-effort-low")).toHaveAttribute("data-default", "true");
    // In a registered project the delegate buttons are live.
    await expect(panel.getByTestId("session-profile-delegate-inherit")).toBeEnabled();
    // The chat is the tab of this window: the clicks in it did not open its project beside it.
    await expect(page.getByTestId("composer-add-menu")).toHaveCount(1);
  });
});

// The app default sits on a previous generation: the chat saves no model, and
// the row that answers must still be drawn outside the folded older ones.
const OLDER_IDS = ["claude-sonnet-5-5", "claude-sonnet-4-6"];
const OLDER_DEFAULT = {
  generatedAt: at,
  defaultProvider: "claude-code",
  providers: [
    row("claude-code", "Claude Code", OLDER_IDS, {
      isDefault: true,
      defaultModel: "claude-sonnet-4-6",
      modelInfo: { "claude-sonnet-5-5": { generation: "current" }, "claude-sonnet-4-6": { generation: "older" } },
    }),
  ],
} as ProvidersSnapshot;

test.describe("older default on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("SPROF-02: the older model in use is in sight with its check", async ({ page, request }) => {
    await patchTopic(request, topicId, { provider: null, model: null });
    await resetPaneStore(request, [topicId]);
    await mockSnapshot(page, OLDER_DEFAULT);
    await page.addInitScript(() => localStorage.setItem("topics-mobile-drawer-collapsed", "1"));
    await page.goto(`${E2E_BASE}/topic/${topicId}`);
    const pill = page.getByTestId("session-profile-pill");
    await expect(pill).toHaveAttribute("data-model", "claude-sonnet-4-6");
    await clickModel(page);
    const panel = page.getByTestId("session-profile-panel");
    await expect(panel).toBeVisible();
    // Shot first, so a red run still shows the menu.
    await page.screenshot({ path: test.info().outputPath("model-menu-older-default-390.png") });
    const inUse = panel.locator('[data-testid="model-row"][data-model="claude-sonnet-4-6"]');
    await expect(inUse).toBeVisible();
    await expect(inUse.getByTestId("session-profile-model-check")).toBeVisible();
    await expect(panel.getByTestId("session-profile-model-check")).toHaveCount(1);
  });
});
