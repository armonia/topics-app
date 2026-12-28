/**
 * THROWAWAY: pictures of the six design works together, for a person to judge.
 * Lives on `topics/design-group-4-shots` only, never merged.
 */
import { mkdirSync } from "node:fs";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, deleteTopic, resetPaneStore } from "./helpers/api-fixtures";
import { openSceneBoard, seedBoardScene } from "./helpers/board-scene";
import { dropRowScene, openRowScene, SHOP, STUDIO, seedRowScene } from "./helpers/row-scene";
import { seedMessage } from "./helpers/seed-messages";

hermetic(test);
test.describe.configure({ timeout: 240_000, retries: 0 });

const OUT = "test-results/gruppo-4";
const SIZES = [
  { width: 390, height: 844, touch: true },
  { width: 834, height: 1112, touch: true },
  { width: 1440, height: 900, touch: false },
];
type Size = (typeof SIZES)[number];

async function open(browser: Browser, size: Size) {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch, colorScheme: "light" });
  return { context, page: await context.newPage() };
}

async function shoot(page: Page, name: string, width: number) {
  mkdirSync(OUT, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/${name}-${width}-${scheme}.png`, animations: "disabled" });
  }
}

/** A scene that does not come is photographed as it stands, and the rest goes on. */
async function attempt(page: Page, name: string, width: number, steps: () => Promise<void>) {
  try {
    await steps();
  } catch (err) {
    console.log(`SHOT FAILED ${name} ${width}: ${String(err).slice(0, 600)}`);
    await shoot(page, `FAILED-${name}`, width).catch(() => {});
  }
}

for (const size of SIZES) {
  const { width } = size;

  test(`chat at work ${width}`, async ({ browser, request }) => {
    const { id } = await createTopic(request, "Schede prodotto sul telefono");
    const { context, page } = await open(browser, size);
    try {
      const sessionKey = `topic:${id.slice(0, 8)}`;
      let parentId: string | undefined;
      const lines: ["user" | "assistant", string][] = [
        ["user", "Le schede prodotto sul telefono sono lente. Sistemiamole tutte prima di gennaio."],
        ["assistant", "Ho guardato le dodici schede più visitate. **La foto grande pesa 1,8 MB** e il telefono la scarica intera.\n\nDivido il lavoro in quattro pezzi."],
        ["user", "Quanto manca? Domani mattina vorrei vederle dal telefono."],
        ["assistant", "Due schede su tre sono pronte. Finisco stanotte e domani alle 9 trovi il link qui."],
      ];
      for (const [role, content] of lines) parentId = (await seedMessage(request, { sessionKey, role, content, parentId })).id;
      await request.put(`/api/topics/${id}/goal`, { data: { content: "Schede prodotto veloci e leggibili sul telefono" } });
      const { goal } = (await (await request.get(`/api/topics/${id}/goal`)).json()) as { goal: { id: string } };
      await request.put(`/api/goals/${goal.id}/steps`, { data: { steps: Array.from({ length: 9 }, (_, i) => ({ content: `Scheda ${i + 1}: foto leggere, prezzi e taglie`, status: i < 3 ? "completed" : i === 3 ? "in_progress" : "pending" })) } });
      await resetPaneStore(request, [id]);
      const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
      await page.route(`**/api/topics/${id}/live-work`, (route) => route.fulfill({ json: { rows: [
        ["w1", "Foto leggere per le schede", "Edit: Photo.tsx", 74], ["w2", "Pagina dei prezzi", "Bash: bun test", 38], ["w3", "Prove sul telefono", "Le prime otto schede passano", 27],
      ].map(([rowId, name, preview, min]) => ({ kind: "agent", id: rowId, name, runtime: "cli", state: "working", preview, startedAt: at(min as number) })) } }));
      await attempt(page, "chat", width, async () => {
        await page.goto(`/?topic=${id}`);
        const row = page.getByTestId("chat-work-row");
        if (!(await row.waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false))) await page.getByRole("treeitem", { name: /Schede prodotto/ }).first().click();
        await expect(page.getByTestId("chat-work-toggle")).toBeVisible({ timeout: 20_000 });
        await shoot(page, "chat-chiusa", width);
        await page.getByTestId("chat-work-toggle").click();
        await expect(page.locator('[data-testid="chat-work-panel"], [data-testid="chat-work-sheet"]')).toBeVisible();
        await shoot(page, "chat-pannello", width);
        // A sheet covers the toggle: Escape closes it.
        if (width < 1440) await page.keyboard.press("Escape");
        else await page.getByTestId("chat-work-toggle").click();
        await page.getByTestId("chat-message-input").filter({ visible: true }).focus();
        await shoot(page, "fuoco-campo-chat", width);
      });
    } finally { await context.close(); await deleteTopic(request, id); }
  });

  test(`board ${width}`, async ({ browser, request }) => {
    await resetPaneStore(request, []);
    const scene = await seedBoardScene(request, `shots-${width}`);
    const { context, page } = await open(browser, size);
    try {
      await attempt(page, "bacheca", width, async () => {
        await openSceneBoard(page, "all");
        await expect(page.locator("[data-task-card]").first()).toBeVisible({ timeout: 20_000 });
        await shoot(page, "bacheca", width);
      });
      await attempt(page, "fuoco-ricerca", width, async () => {
        const field = page.getByTestId("filter-token-input").filter({ visible: true }).first();
        if ((await field.count()) === 0) await page.getByTestId("board-filters-open").first().click();
        await page.getByTestId("filter-token-input").filter({ visible: true }).first().focus({ timeout: 10_000 });
        await shoot(page, "fuoco-ricerca-bacheca", width);
        await page.keyboard.press("Escape");
      });
      await attempt(page, "fuoco-risposta", width, async () => {
        await openSceneBoard(page, "all");
        await page.locator("[data-task-card]").filter({ hasText: "Modulo di contatto" }).first().click();
        const drawer = page.getByTestId("task-detail-drawer");
        await expect(drawer).toBeVisible({ timeout: 15_000 });
        await shoot(page, "scheda-card", width);
        await drawer.getByTestId("task-composer").locator("textarea").first().focus({ timeout: 10_000 });
        await shoot(page, "fuoco-risposta-card", width);
      });
    } finally { await context.close(); await scene.dispose(request); }
  });

  test(`full column ${width}`, async ({ browser, request }) => {
    const scene = await seedRowScene(request);
    const { context, page } = await open(browser, size);
    try {
      await attempt(page, "colonna", width, async () => {
        await openRowScene(page, request, scene);
        await page.mouse.move(width - 5, 5);
        await shoot(page, "colonna", width);
        const project = page.getByTestId(`project-toggle-${SHOP}`);
        const card = page.locator(".row-card").filter({ has: project });
        for (const scheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await page.waitForTimeout(400);
          const box = (await card.first().boundingBox())!;
          await page.screenshot({ path: `${OUT}/riga-progetto-${width}-${scheme}.png`, clip: { x: box.x, y: box.y, width: box.width, height: box.height * 2 } });
        }
        await page.getByTestId(`project-toggle-${STUDIO}`).click({ button: "right" });
        await page.waitForTimeout(1500);
        await shoot(page, "menu-progetto", width);
      });
    } finally { await context.close(); await dropRowScene(request, scene); }
  });

  test(`new tab ${width}`, async ({ browser, request }) => {
    await resetPaneStore(request, []);
    const { context, page } = await open(browser, size);
    try {
      await attempt(page, "nuova-tab", width, async () => {
        await goToApp(page);
        await page.keyboard.press("Meta+n");
        const tab = page.locator('[data-testid="browser-new-tab"]:visible');
        await expect(tab).toBeVisible({ timeout: 20_000 });
        await tab.getByTestId("browser-new-tab-input").fill("Prepara le foto per il catalogo");
        await expect(tab.getByTestId("new-tab-who")).toBeVisible({ timeout: 15_000 });
        await shoot(page, "nuova-tab", width);
        // The pill itself, with the usual model: mounted by the first reach, it must stay in sight.
        await tab.getByTestId("new-tab-who").click();
        await expect(page.getByTestId("session-profile-panel")).toBeVisible({ timeout: 15_000 });
        await shoot(page, "nuova-tab-pannello-modello", width);
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("session-profile-panel")).toBeHidden();
        await shoot(page, "nuova-tab-pillola", width);
      });
    } finally { await context.close(); }
  });
}
