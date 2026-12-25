import type { Page } from "@playwright/test";

/**
 * The test server has no quota history, so it cannot turn a list price into a
 * share of an account's week: a spec that reads such a share serves the rate
 * itself. 0.05 points per dollar is what a real week measured in December 2026.
 */
export async function stubQuotaRate(page: Page, pointsPerUsd = 0.05): Promise<void> {
  await page.route("**/api/usage/quota-rate", (route) => route.fulfill({ json: { pointsPerUsd } }));
}
