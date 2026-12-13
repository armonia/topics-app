import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Helper condiviso per le pane utility (Dashboard, Board).
 *
 * Le pane utility hanno cambiato porta due volte: prima bottoni nella testata
 * standalone, poi il dropdown «Settings & Tools» (Topics ▾), oggi il menu «New»
 * (⌘N) come ogni altra pane.
 */

/**
 * Apre una pane UTILITY (Dashboard, Cron, Board) dal menu «New» della sidebar —
 * il «+» ⌘N, che è l'unico posto da cui si apre una pane.
 *
 * Stavano nel dropdown «Settings & Tools» (Topics ▾) con nomi loro
 * («Statistics», «Cron Jobs»); erano il menu «+» con altre etichette, e il
 * dropdown è tornato a essere solo vista + azioni di layout + Settings.
 *
 * Il locator è il `data-testid` della riga e non il nome accessibile: le righe
 * di `PaneAddMenu` sono `role="menuitem"` dentro un `role="menu"` (da baff80a5),
 * quindi `getByRole("button", …)` non le trova — stessa scelta di
 * `helpers/terminal-workspace.ts`. In più il testid non collide col bottone
 * omonimo nell'intestazione della pane, una volta che la pane è aperta e
 * sopravvive alla suite seriale.
 */
export async function openAddMenuPane(
  page: Page,
  type: "dashboard" | "board",
) {
  // By TESTID: the title contains the shortcut, which changes with the platform
  // (⌘N on a Mac, Ctrl+N elsewhere). See the note in dashboard.spec.ts.
  //
  // `.first()` IS THE SIDEBAR'S TRIGGER, and it is not a tolerance for a stray
  // duplicate. Once ANY pane is open the tab bar grows a second «+» carrying
  // the same testid, so from the second test of a file onwards - the pane store
  // survives between tests in the same worker - strict mode found two and threw
  // before the menu ever opened. The one that always exists, open panes or not,
  // is the one in the column.
  await page.getByTestId("pane-add-menu-trigger").first().click();
  const row = page.getByTestId(`pane-add-menu-${type}`);
  await row.waitFor({ state: "visible", timeout: 5000 });
  await row.click();
}

/**
 * Opens the add-pane «+» menu that carries `itemTestId` and returns that item,
 * visible and ready to click. Throws when no «+» offers it.
 *
 * Since LAYOUT-43 a project window whose tabs live in the sidebar has no «+»
 * in its own tab bar: the project's «+» is the one on its sidebar row, inside
 * the hover rail (`.row-actions`, transparent and untouchable until the row is
 * hovered). So every trigger is hovered before it is clicked; the triggers of
 * the content area keep working as before. The last trigger is tried first:
 * the innermost bar, then the sidebar rows of the open projects.
 *
 * Hardened against a suite-wide workspace: a pane left by an earlier spec
 * leaves a trigger in the DOM but off screen, and an unbounded `click()` hangs
 * on it until the test budget runs out (measured 12/08: 3 reds in a row). So
 * the walk goes backwards (the newest trigger is the last), skips the
 * invisible ones before touching them, caps each click at 3s, and the item is
 * clicked by the caller, outside the walk.
 */
export async function openAddMenuItem(page: Page, itemTestId = "pane-add-menu-kanban", scope: Page | Locator = page): Promise<Locator> {
  // `scope` narrows the triggers (a project window's own «+»); the menu itself is a portal on the page.
  const triggers = scope.getByTestId("pane-add-menu-trigger");
  const item = page.getByTestId(itemTestId);
  // Wait for a trigger instead of counting them: right after a goto the shell
  // may not have mounted yet, and a count of 0 gave up in about a second.
  await expect(triggers.locator("visible=true").first()).toBeVisible();
  for (let i = (await triggers.count()) - 1; i >= 0; i--) {
    const t = triggers.nth(i);
    if (!(await t.isVisible().catch(() => false))) continue;
    await t.hover({ force: true, timeout: 3000 }).catch(() => {});
    if (!(await t.click({ timeout: 3000 }).then(() => true, () => false))) continue;
    if (await item.waitFor({ state: "visible", timeout: 2000 }).then(() => true, () => false)) return item;
    await page.keyboard.press("Escape");
  }
  throw new Error(`no + menu with a ${itemTestId} entry found`);
}
