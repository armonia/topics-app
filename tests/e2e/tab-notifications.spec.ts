/**
 * TAB-BADGE E2E tests: Tab notification badges
 *
 * Tests the unified notification badge system on pane tabs.
 * Uses WebSocket interception to inject events and verify badge rendering.
 */
import { test, expect } from "@playwright/test";
import { attentionUpdated } from "./helpers/attention";
import { interceptWebSocket } from "./helpers/ws-helpers";
import { createTopic, deleteTopic, resetPaneStore, seedPaneStore } from "./helpers/api-fixtures";
import { E2E_BASE } from "./helpers/test-server";
import { hermetic } from "./fixtures/hermetic";

// Confine ermetico: questo file riparte dalla baseline del globalSetup, non
// dallo stato lasciato dalle spec precedenti. Vedi fixtures/hermetic.ts.
hermetic(test);

const TS = Date.now();
const BASE = E2E_BASE;

let topicA: { id: string; name: string };
let topicB: { id: string; name: string };

test.beforeAll(async ({ request }) => {
  topicA = await createTopic(request, `Badge-A-${TS}`);
  topicB = await createTopic(request, `Badge-B-${TS}`);
});

test.afterAll(async ({ request }) => {
  await deleteTopic(request, topicA.id).catch(() => {});
  await deleteTopic(request, topicB.id).catch(() => {});
});

// I test qui ragionano su QUALI tab sono aperti e quale è attivo (A inattivo →
// badge, B focalizzato → niente badge). I due helper qui sotto seminano la
// chiave legacy `openPanels`, che però il client NON legge più: i tab di A e B
// arrivano dal pane-store (li apre createTopic), e quello è UNO solo per tutta
// la suite seriale — le pane lasciate dai file precedenti restano lì. Reset ad
// A e B soltanto: né più (una pane di utilità superstite renderebbe ambiguo il
// locator di TAB-BADGE-10/11) né meno (i tab servono).
test.beforeEach(async ({ request }) => {
  await resetPaneStore(request, [topicA.id, topicB.id]);
});

/**
 * Titles the removed ClaudePhaseDot used — none must survive anywhere. Used by
 * PARITY-01 below (moved here from `notification-badge-parity.spec.ts`).
 */
const LEGACY_DOT_TITLES = [
  "Awaiting your approval",
  "Claude is generating…",
  "Claude is running a tool",
  "Claude replied — waiting for you",
  "Approval timed out — still waiting on you",
  "Session error",
  "Finished a turn — click to open",
];

/**
 * The mark as the server writes it now (notifications-redesign, TAB-BADGE-01
 * and PARITY-01 modified): `attention:updated`, staged after the socket's own
 * `attention:init`, which replaces the store and would wipe an earlier frame.
 */
async function stage(ws: Awaited<ReturnType<typeof interceptWebSocket>>, frame: ReturnType<typeof attentionUpdated>): Promise<void> {
  await expect.poll(() => ws.getByType("attention:init").length, { timeout: 15_000 }).toBeGreaterThan(0);
  ws.send(frame);
}

/** Navigate with both topics pre-opened as panels, B focused */
async function goWithTwoTabs(page: import("@playwright/test").Page) {
  await page.request.put(`${BASE}/api/ui-state/panels`, {
    data: { openPanels: [topicA.id, topicB.id] },
  });
  await page.request.put(`${BASE}/api/ui-state/panel-order`, {
    data: { order: [topicA.id, topicB.id], pinned: [topicA.id, topicB.id] },
  });
  await page.goto("/");
  await page.waitForSelector('[aria-label="Topics sidebar"]', {
    state: "visible",
    timeout: 15000,
  });
  // Wait for both tabs to render
  await page.locator(`[data-pane-id="${topicA.id}"]`).waitFor({ state: "visible", timeout: 10000 });
  await page.locator(`[data-pane-id="${topicB.id}"]`).waitFor({ state: "visible", timeout: 10000 });
  // Click B to make it active (A becomes inactive)
  await page.locator(`[data-pane-id="${topicB.id}"]`).click();
}

/** Navigate with one topic pre-opened */
async function goWithOneTab(page: import("@playwright/test").Page) {
  await page.request.put(`${BASE}/api/ui-state/panels`, {
    data: { openPanels: [topicA.id] },
  });
  await page.request.put(`${BASE}/api/ui-state/panel-order`, {
    data: { order: [topicA.id], pinned: [topicA.id] },
  });
  await page.goto("/");
  await page.waitForSelector('[aria-label="Topics sidebar"]', {
    state: "visible",
    timeout: 15000,
  });
  await page.locator(`[data-pane-id="${topicA.id}"]`).waitFor({ state: "visible", timeout: 10000 });
}

test.describe("Tab Notification Badges", () => {
  test("TAB-BADGE-01: badge appears on inactive chat tab for unread messages", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TAB-BADGE-01" });

    const ws = await interceptWebSocket(page);
    await goWithTwoTabs(page);

    // Inject unread for topic A (the inactive one)
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 3 }));

    // Badge should appear on topic A's tab
    const tabA = page.locator(`[data-pane-id="${topicA.id}"]`);
    const badge = tabA.locator("span").filter({ hasText: /^3$/ });
    await expect(badge).toBeVisible({ timeout: 5000 });

    // Unread on a subject that is not lit paints nothing: a chat waiting on
    // its job with two unread (a woken turn) has no number.
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "working", unread: 2 }));
    await expect(tabA.locator("[data-notification-count]")).toHaveCount(0, { timeout: 5000 });
    // A lit subject with no unread still shows one.
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "needs-you", reason: "permission", unread: 0 }));
    await expect(tabA.locator("[data-notification-count]")).toHaveAttribute("data-notification-count", "1", { timeout: 5000 });
    // A question is counted by its own chip (OPENQ-11), once: the number steps back.
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "needs-you", reason: "question", unread: 0 }));
    await expect(tabA.getByTestId("questions-chip").locator("[data-count]")).toHaveAttribute("data-count", "1", { timeout: 5000 });
    await expect(tabA.locator("[data-notification-count]")).toHaveCount(0);
  });

  test("TAB-BADGE-02: badge clears when tab is activated", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TAB-BADGE-02" });

    const ws = await interceptWebSocket(page);
    await goWithTwoTabs(page);

    // Inject unread for topic A
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 5 }));

    const tabA = page.locator(`[data-pane-id="${topicA.id}"]`);
    const badge = tabA.locator("span").filter({ hasText: /^5$/ });
    await expect(badge).toBeVisible({ timeout: 5000 });

    // Click tab A to activate it
    await tabA.click();

    // Opening it is seeing it: the active tab shows no number, and the seen
    // door answers with the server's row.

    // Badge should disappear
    await expect(badge).not.toBeVisible({ timeout: 5000 });
  });

  test("TAB-BADGE-07: no badge on active tab", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "TAB-BADGE-07" });

    const ws = await interceptWebSocket(page);
    await goWithOneTab(page);

    // Inject unread for the ACTIVE tab
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 2 }));

    const tabA = page.locator(`[data-pane-id="${topicA.id}"]`);
    // `data-attention` is the raw tier the server pushed, painted on the tab
    // regardless of active/seen state. Waiting for it to land is the
    // deterministic stand-in for the old fixed `waitForTimeout`: it proves
    // the websocket message was applied to the store BEFORE the negative
    // assertion below runs, instead of hoping a guessed delay was enough.
    await expect(tabA).toHaveAttribute("data-attention", "done", { timeout: 5000 });

    // Badge should NOT appear — tab is active, suppressOnSelect zeroes it in
    // the same render that landed `data-attention` above. A badge on an
    // active tab still renders (in its onFill color variant), so the count
    // marker is the only reliable negative check.
    //
    // The timeout here MUST stay under SEEN_DWELL_MS (1200ms, shared/attention.ts):
    // this pane is foreground, so `seeSubject` fires at the dwell and marks the
    // subject seen server-side, which would ALSO zero the count -- independently
    // of `suppressOnSelect`. A default (multi-second) timeout lets a broken
    // `suppressOnSelect` pass anyway, because the retry loop just waits out the
    // dwell and finds count 0 for the wrong reason. Asserting inside the dwell
    // window means a badge that renders even for one frame is still caught.
    await expect(tabA.locator("[data-notification-count]")).toHaveCount(0, { timeout: 500 });
  });

  test("TAB-BADGE-09: badge styling is pill-shaped and non-intrusive", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TAB-BADGE-09" });

    const ws = await interceptWebSocket(page);
    await goWithTwoTabs(page);

    const tabA = page.locator(`[data-pane-id="${topicA.id}"]`);
    const widthOfTab = () => tabA.evaluate((el) => el.getBoundingClientRect().width);
    const before = await widthOfTab();

    // Inject unread for topic A
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 42 }));

    const badge = tabA.locator("span").filter({ hasText: /^42$/ });
    const widthBefore = await tabA.evaluate((el) => el.getBoundingClientRect().width);
    await expect(badge).toBeVisible({ timeout: 5000 });

    // Verify badge has a background color (not transparent)
    const bgColor = await badge.evaluate(
      (el) => getComputedStyle(el).backgroundColor
    );
    expect(bgColor).not.toBe("rgba(0, 0, 0, 0)");
    expect(bgColor).not.toBe("transparent");

    // The badge takes no width of its own (no layout shift).
    await expect.poll(() => tabA.evaluate((el) => el.getBoundingClientRect().width)).toBe(widthBefore);
  });

  test("TAB-BADGE-08: multiple panes show independent badges", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "TAB-BADGE-08" });

    const ws = await interceptWebSocket(page);
    await goWithTwoTabs(page);

    // B is active, inject unread for A (inactive)
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 2 }));

    const tabA = page.locator(`[data-pane-id="${topicA.id}"]`);
    const badgeA = tabA.locator("span").filter({ hasText: /^2$/ });
    await expect(badgeA).toBeVisible({ timeout: 5000 });

    // Switch to A (makes B inactive), then inject unread for B
    await tabA.click();
    await stage(ws, attentionUpdated(`topic:${topicB.id}`, { state: "finished", unread: 7 }));

    // B should show badge
    const tabB = page.locator(`[data-pane-id="${topicB.id}"]`);
    const badgeB = tabB.locator("span").filter({ hasText: /^7$/ });
    await expect(badgeB).toBeVisible({ timeout: 5000 });

    // A should have no badge (it's active)
    const badgeANow = tabA.locator("span.rounded-full.bg-primary");
    await expect(badgeANow).toHaveCount(0);
  });

  /**
   * PARITY-01 — moved here from `notification-badge-parity.spec.ts`.
   *
   * It belongs in this file: that spec's own header said it existed only to
   * cover the half this one misses ("existing tab-notifications.spec only
   * checks the tab bar"), and it was already a byte-for-byte copy of this
   * file's harness — same `interceptWebSocket`, same two seeded topics, same
   * `resetPaneStore` boundary in `beforeEach`. Two files for one contract meant
   * the tab-bar half and the sidebar half could drift apart unnoticed, which is
   * exactly the divergence the badge unification exists to prevent.
   *
   * It keeps its own navigation instead of calling `goWithTwoTabs`: it asserts
   * on the SIDEBAR row by topic name, so it needs the pane-store reset to land
   * before the row is read, and inlining that keeps the sequence visible.
   */
  test("PARITY-01: unread shows on the tab with its count AND on the sidebar row with its sign; no Claude phase dot survives", async ({
    page,
  }) => {
    test.info().annotations.push({ type: "spec", description: "PARITY-01" });

    const ws = await interceptWebSocket(page);

    // Open both topics; focus B so A is inactive on the tab bar AND unfocused
    // in the sidebar (both surfaces should then show A's badge).
    await page.request.put(`${BASE}/api/ui-state/panels`, {
      data: { openPanels: [topicA.id, topicB.id] },
    });
    await page.request.put(`${BASE}/api/ui-state/panel-order`, {
      data: { order: [topicA.id, topicB.id], pinned: [topicA.id, topicB.id] },
    });
    // Reset the authoritative pane channel to EXACTLY these two topics — legacy
    // openPanels is UNIONED with pane-store-v2 on hydrate, so stale panes from
    // the shared test DB otherwise leak in as extra tabs and shift the badges.
    await resetPaneStore(page.request, [topicA.id, topicB.id]);
    await page.goto("/");
    await page.waitForSelector('[aria-label="Topics sidebar"]', {
      state: "visible",
      timeout: 15000,
    });
    await page.locator(`[data-pane-id="${topicA.id}"]`).waitFor({ state: "visible", timeout: 10000 });
    await page.locator(`[data-pane-id="${topicB.id}"]`).click();

    // Seed an unread notification on the inactive topic A.
    await stage(ws, attentionUpdated(`topic:${topicA.id}`, { state: "finished", unread: 2 }));

    // (1) Tab bar tab A shows badge "2".
    const tabBadge = page
      .locator(`[data-pane-id="${topicA.id}"]`)
      .locator("span")
      .filter({ hasText: /^2$/ });
    await expect(tabBadge).toBeVisible({ timeout: 5000 });

    // (2) Sidebar row A says it too, with the sign of its state (no number since 27/12).
    const sidebarRow = page.locator(`[role="treeitem"][aria-label="${topicA.name}"]`);
    await expect(sidebarRow).toBeVisible({ timeout: 5000 });
    await expect(sidebarRow).toHaveAttribute("data-row-state", "unread", { timeout: 5000 });

    // (3) No legacy Claude phase dot anywhere on the page.
    for (const title of LEGACY_DOT_TITLES) {
      await expect(page.locator(`[title="${title}"]`)).toHaveCount(0);
    }
  });

  /** Seed an extra non-chat pane (e.g. agents/board) into BOTH the legacy
   *  openPanels endpoint AND the pane-store-v2 snapshot, so the renderer
   *  picks it up regardless of which path App.tsx hydrates from. Idempotent. */
  async function seedExtraPane(
    request: import("@playwright/test").APIRequestContext,
    paneId: string,
    type: string,
    chatIds: readonly string[],
  ): Promise<void> {
    // Legacy openPanels — overwrite with the full set in stable order.
    await request.put(`${BASE}/api/ui-state/panels`, {
      data: { openPanels: [...chatIds, paneId] },
      ignoreHTTPSErrors: true,
    });
    await request.put(`${BASE}/api/ui-state/panel-order`, {
      data: { order: [...chatIds, paneId], pinned: [...chatIds, paneId] },
      ignoreHTTPSErrors: true,
    });

    // pane-store-v2 — read-modify-write so we don't clobber per-pane metadata
    // seeded by earlier helpers (chat panes already wired up). seedPaneStore
    // re-runs this builder per attempt, so each retry amends a FRESH read and
    // supplies the lastSeq the client's LWW gate needs.
    type Snapshot = {
      panes: Record<string, unknown>;
      groups: Record<string, { id: string; paneIds: string[]; splitRatio: number; splitAxis: string }>;
      projects: Record<string, unknown>;
      groupOrder: string[];
      closedStack: unknown[];
    };
    await seedPaneStore(request, async () => {
      let snapshot: Snapshot = {
        panes: {},
        groups: { "group:default": { id: "group:default", paneIds: [], splitRatio: 1, splitAxis: "horizontal" } },
        projects: {},
        groupOrder: ["group:default"],
        closedStack: [],
      };
      const cur = await request.get(`${BASE}/api/ui-state/pane-store-v2`, { ignoreHTTPSErrors: true });
      if (cur.ok()) {
        const body = (await cur.json()) as { value?: Snapshot };
        if (body?.value && typeof body.value === "object" && "groups" in body.value) snapshot = body.value;
      }
      snapshot.panes[paneId] = { id: paneId, type, title: type };
      const g = snapshot.groups["group:default"];
      if (g && !g.paneIds.includes(paneId)) g.paneIds.push(paneId);
      return snapshot;
    });
  }


});
