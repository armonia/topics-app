/** The way into the new tab's field, shared by the `newtab-arc` specs. */
import { expect, type Page } from "@playwright/test";
import { goToApp } from "../helpers";
import { fixtureSnapshot } from "./newtab-field";
import { bringTabForward } from "./tab-front";

export type Sites = ReturnType<typeof fixtureSnapshot>["sites"];

export interface NewTabMocks {
  mockBrowserWs: () => Promise<void>;
  mockBrowserContexts: (c: never[]) => Promise<void>;
  mockRemoteBrowserPane: () => Promise<void>;
}

/**
 * Mocks, history, project open, new-tab visible — scoped to the empty pane.
 * Every navigate the pane issues is captured on BOTH channels it can take:
 * the mocked WS records `nav` messages, and the interact route below (last
 * registered, so it wins over the fixture's broader mock with the same
 * shape) records the REST fallback. Returns the scope plus the recording.
 */
export async function openNewTabPane(page: Page, mocks: NewTabMocks, projectDir: string, contextId: string, sites?: Sites) {
  await mocks.mockBrowserWs();
  await mocks.mockBrowserContexts([]);
  await mocks.mockRemoteBrowserPane();
  const restNavigates: { action?: unknown; url?: unknown }[] = [];
  await page.route("**/api/browsers/*/interact", async (route) => {
    try {
      restNavigates.push(route.request().postDataJSON() as { action?: unknown; url?: unknown });
    } catch {
      /* a body that is not JSON is not a navigation either */
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });
  const history = fixtureSnapshot();
  await page.addInitScript(({ sites, pages }) => {
    localStorage.setItem("topics:browser-sites:v1", JSON.stringify(sites));
    localStorage.setItem("topics:browser-pages:v1", JSON.stringify(pages));
  }, { ...history, sites: sites ?? history.sites });
  await goToApp(page);
  // The project is a top-level tab once seeded: open it there, not through
  // the sidebar, whose section toggle has no language-free handle.
  const projectPaneId = `project:${encodeURIComponent(projectDir)}`;
  await bringTabForward(page.locator(`[data-pane-id="${projectPaneId}"]`));
  await bringTabForward(page.getByTestId("project-window").locator(`[data-testid^="pane-tab-"][data-pane-id="browser:${contextId}"]`));
  const scope = page.locator(`[data-browser-pane="${contextId}"]`);
  await expect(scope.getByTestId("browser-new-tab-input")).toBeVisible({ timeout: 15_000 });
  return { scope, restNavigates };
}
