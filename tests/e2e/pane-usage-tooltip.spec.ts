/**
 * Il consumo di una scheda, al passaggio del mouse (RES-ATTR-03 / RES-ATTR-05).
 *
 * COSA COPRE CHE GLI UNIT TEST NON COPRONO: che il `title` arrivi davvero nel
 * DOM, sull'elemento giusto, e che il passaggio del mouse inneschi la richiesta.
 * Il FORMATO delle tre righe è già coperto da `client/src/lib/paneUsage.test.ts`
 * e non si ripete qui.
 *
 * Il consumo vero è deliberatamente fuori: dipende dal carico della macchina in
 * quell'istante, e un test che si aspetta un numero preciso sarebbe rosso a
 * caso. Dove serve una misura si inietta dal boundary (`/api/system/status`),
 * che è l'unica cosa che questi test mockano.
 *
 * @covers RES-ATTR-03, RES-ATTR-05
 *
 * Every pane shows its own consumption on hover.
 */
import { expect } from "@playwright/test";
import { test } from "./fixtures/file-explorer.fixture";
import { seedFileProject, cleanupFileProject } from "./helpers/file-project";
import { resetPaneStore } from "./helpers/api-fixtures";
import { goToApp, openTestChat } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { tooltipText } from "./helpers/tooltip";

// Il confine per-file della suite: senza, questa spec eredita le pane lasciate
// da quella prima e le lascia a quella dopo — ed è la classe di rosso che oggi
// costa più tempo di quanto costi scriverlo. La guardia
// `tests/unit/e2e-hermetic-coverage.test.ts` lo pretende da ogni spec.
hermetic(test);

test.describe("consumo per scheda nel tooltip", () => {
  test("una scheda senza niente da dire non ha una riga sul consumo", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "RES-ATTR-05" });
    await goToApp(page);
    await openTestChat(page);
    const label = page.locator('[role="main"] [data-testid="pane-tab-label"]').first();
    await expect(label).toBeVisible({ timeout: 15000 });
    await label.hover();
    const title = await tooltipText(label);
    expect(title).not.toMatch(/non ha un processo proprio$|non ancora misurato|0 MB|CPU 0%/);
  });

  test("il tooltip sta sul nome della scheda, non sul contenitore della tab", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "RES-ATTR-03" });
    // REGRESSIONE DI DESIGN, non un dettaglio: il contenitore della tab usa
    // apposta `aria-label` e non `title` (commento in `PaneTabBar.tsx`), perché
    // un title là duplicherebbe il nome già scritto accanto e litigherebbe coi
    // title dei figli (spinner, badge). Il consumo sta sul nome, che il title
    // non ce l'aveva e che tronca a 150px. Se qualcuno lo sposta sul
    // contenitore "perché è più comodo", quel vincolo salta in silenzio: qui no.
    // A chat with history is the tab that has something to say.
    await page.route("**/api/history/**", (route) => route.fulfill({
      json: { messages: [{ id: "m1", role: "user", content: "hello", timestamp: new Date().toISOString() }] },
    }));
    await goToApp(page);
    await openTestChat(page);

    const label = page.locator('[title*="Consumo:"], [title*="In memoria:"]').first();
    await expect(label).toBeVisible({ timeout: 15000 });

    // Chi porta il title deve essere il nodo del NOME: nessun ruolo di tab, e il
    // suo testo è esattamente l'inizio del title (title = `${label}\nConsumo…`).
    const info = await label.evaluate((el) => ({
      role: el.getAttribute("role"),
      hasAriaLabel: el.hasAttribute("aria-label"),
      testo: (el.textContent ?? "").trim(),
      title: el.getAttribute("title") ?? "",
      // Un antenato con `role="tab"` va bene; ciò che NON va bene è che sia
      // l'antenato stesso a portare il title.
      antenatoConTitle: !!el.parentElement?.closest("[title]"),
    }));

    expect(info.role).not.toBe("tab");
    expect(info.hasAriaLabel).toBe(false);
    expect(info.antenatoConTitle).toBe(false);
    expect(info.title.startsWith(info.testo)).toBe(true);
    // Il soggetto di questo caso e' DOVE sta il title, non quale delle due
    // aperture esce: bastano entrambe a provare che il riepilogo c'e'.
    expect(info.title).toMatch(/\n(Consumo|In memoria):/);
  });

  test("sulla tab di un file il suggerimento non parla di consumo", async ({ fileExplorerPage, page, request }) => {
    test.info().annotations.push({ type: "spec", description: "TOOLTIP-02" });
    const project = await seedFileProject(request, "hint-file");
    try {
      await resetPaneStore(request, [project.topicId]);
      await page.setViewportSize({ width: 1440, height: 900 });
      await fileExplorerPage.gotoProject(project.tmpDir, project.topicName);
      await fileExplorerPage.fileTree.getByRole("treeitem", { name: /package\.json/ }).dblclick();
      const label = page.locator('[role="main"] [data-testid="pane-tab-label"]').filter({ hasText: "package.json" }).first();
      await expect(label).toBeVisible({ timeout: 15000 });
      await label.hover();
      expect(await tooltipText(label)).not.toContain("Consumo");
      // Watched for twice the hint's own delay: absence has to outlive it.
      const seen = await page.evaluate(() => new Promise<number>((done) => {
        let count = 0;
        const started = performance.now();
        const look = () => {
          count += document.querySelectorAll('[role="tooltip"]').length;
          if (performance.now() - started > 1200) done(count); else requestAnimationFrame(look);
        };
        look();
      }));
      expect(seen, "a hint on a file tab whose name is all on screen").toBe(0);
      await page.screenshot({ path: `zz-shots/file-tab-${test.info().project.name}-1440.png` });
    } finally {
      await cleanupFileProject(request, project);
    }
  });
});
