import { test as base, expect, type Page } from "@playwright/test";
import { closeProfileMenu } from "../helpers/open-perf-panel";
import { openHomePanel, openSettingsFromMenu } from "../helpers/user-menu";

export class SettingsPage {
  constructor(private page: Page) {}

  // --- Navigation ---

  /**
   * Open the AI providers, the form a person comes for first. Since the
   * 04/10/2026 revision it is a level of the model selector (a centred sheet
   * with no chat open), opened by one host (`openHomePanel`, SETHOME-01).
   */
  async openSettings() {
    await openHomePanel(this.page, "providers");
    await this.page.getByTestId("providers-level").waitFor({ state: "visible", timeout: 15_000 });
  }

  // --- Mock Helpers ---

  /**
   * Mock ui-state endpoints for theme and settings.
   * Must be called BEFORE page.goto().
   */
  async mockUiStateEndpoints() {
    await this.page.route("**/api/ui-state/theme", async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify("system"),
        });
      } else if (method === "PUT") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      } else {
        await route.fallback();
      }
    });

    await this.page.route("**/api/ui-state/settings", async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            theme: "system",
            fontSize: 13,
            messageDensity: "comfortable",
            sidebarWidth: 260,
          }),
        });
      } else if (method === "PUT") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      } else {
        await route.fallback();
      }
    });
  }

  // --- Locator Getters ---

  /** The AI providers' levels, in the selector or in the sheet. */
  get panel() {
    return this.page.getByTestId("ai-providers-settings");
  }

  /** Closes the providers, and the selector they opened in: one Escape per
   *  level until nothing of them is left. */
  async closeSettings() {
    const open = this.page.locator('[data-testid="ai-providers-settings"], [data-testid="session-profile-panel"], [data-testid="home-panel-providers"]');
    await expect(async () => {
      if (await open.count() === 0) return;
      await this.page.keyboard.press("Escape");
      await expect(open).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 10_000 });
  }

  // --- The appearance controls, which live on the Settings page ---

  /**
   * Opens the «Appearance» page through the user menu: theme, text size, chat
   * width and density, direct controls applied on change. Hands back the page.
   */
  async openAppearance() {
    return openSettingsFromMenu(this.page, "appearance");
  }

  /** Closes the user menu if it is still open (a page leaves none). */
  async closeMenu() {
    await closeProfileMenu(this.page);
  }

  themeRadio(mode: "light" | "dark" | "system") {
    return this.page.getByTestId(`settings-theme-${mode}`);
  }

  densityRadio(density: "compact" | "comfortable") {
    return this.page.getByTestId(`settings-density-${density}`);
  }

  /** The text size, a slider: right and left move it one step. */
  get fontSizeStepper() {
    return this.page.locator('[data-testid="settings-pane"] [data-setting="fontSize"] [role="slider"]');
  }

  /** The other slider of the page: the ceiling of the chat column. */
  get chatWidthStepper() {
    return this.page.locator('[data-testid="settings-pane"] [data-setting="chatWidth"] [role="slider"]');
  }
}

export const test = base.extend<{ settingsPage: SettingsPage }>({
  settingsPage: async ({ page }, use) => {
    await use(new SettingsPage(page));
  },
});
