/** A project divided in cells side by side, one pane in front of each, opened in its own page with the tabs where a test wants them. */
import { expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { projectLayoutKey, projectPanesKey } from "../../../shared/project-keys";
import { resetPaneStore, seedProjectInnerPanes, seedProjectPane } from "./api-fixtures";
import { E2E_BASE } from "./test-server";

export interface SplitScene {
  project: string;
  /** The panes of each cell, the first one in front. */
  cells: string[][];
  chats: string[];
  others?: { id: string; type: string; title: string; [key: string]: unknown }[];
  tabs: "side" | "top";
  /** The app's own column. */
  column: boolean;
  /** The project's column of files. */
  files?: boolean;
  width: number;
  height?: number;
  mac?: boolean;
  dark?: boolean;
  /** What the server must hold before the page is opened. */
  before?: (request: APIRequestContext) => Promise<void>;
  /** What the page must have before the app starts in it. */
  prepare?: (page: Page) => Promise<void>;
}

export async function openSplitProject(browser: Browser, s: SplitScene): Promise<Page> {
  const groups = s.cells.map((paneIds, i) => ({ id: `group:cell-${i}`, paneIds, activePaneId: paneIds[0], type: "chat" }));
  const layout = { groups, rows: [{ groupIds: groups.map((g) => g.id), widths: groups.map(() => 1 / groups.length) }], rowHeights: [1], sidebarCollapsed: !s.files, focusedGroupId: groups.at(-1)!.id };
  const tabState = { nonChatPanes: s.others ?? [], openChatTopicIds: s.chats, activeChatTopicId: s.chats[0] };
  const context = await browser.newContext({
    baseURL: E2E_BASE, locale: "it-IT", colorScheme: s.dark === false ? "light" : "dark", viewport: { width: s.width, height: s.height ?? 860 },
    storageState: { cookies: [], origins: [{ origin: E2E_BASE, localStorage: [
      { name: "app-settings", value: JSON.stringify({ tabsPosition: s.tabs, sidebarCollapsed: !s.column }) },
      { name: projectLayoutKey(s.project), value: JSON.stringify(layout) },
      { name: projectPanesKey(s.project), value: JSON.stringify(tabState) },
    ] }] },
  });
  const page = await context.newPage();
  await resetPaneStore(context.request, []);
  await seedProjectInnerPanes(context.request, s.project, s.others ?? [], s.chats);
  await seedProjectPane(context.request, s.project);
  await s.before?.(context.request);
  await s.prepare?.(page);
  await page.goto(s.mac ? "/?windowChrome=mac" : "/");
  await expect(page.locator('[data-testid="project-window"] [data-split-leaf]')).toHaveCount(s.cells.length, { timeout: 25_000 });
  // The column follows the account's settings once they are read: it is put where the test wants it.
  const main = page.locator("#main-content");
  if (((await main.getAttribute("data-column-toggle")) === "header") !== s.column) await page.getByTestId(s.column ? "sidebar-reopen" : "sidebar-collapse").first().click();
  await expect(main).toHaveAttribute("data-column-toggle", s.column ? "header" : "content");
  return page;
}
