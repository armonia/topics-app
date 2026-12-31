import { test, expect } from "./fixtures/test-fixtures";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { openSettingsFromMenu } from "./helpers/user-menu";

hermetic(test);

/**
 * THE CLOUD ROW IN THE MACHINES SECTION shows, per account, the week used, the pace and the
 * renewal, and says on screen what the amber colour means.
 * @covers MACHINE-02
 */
test("the cloud row shows each account's pace and explains the amber one", async ({ page }) => {
  const cloud = {
    id: "cloud-1", name: "Cloud", hostname: "cloud", arch: "", platform: "", daemonVersion: "0.0.0",
    status: "online", lastHeartbeatAt: "", lastSeenAt: "", acknowledgedWarnings: {},
    baseUrl: "https://cloud.local", slots: null, createdAt: "", updatedAt: "",
    cloud: {
      liveSessions: 0, slots: 2, slotsReason: null, offReason: null,
      pace: [
        { account: "acct-a", usedPct: 27, ratePerHour: 11, allowedPerHour: 1.2, resetsAtMs: Date.now() + 5 * 86_400_000, over: true },
        { account: "acct-b", usedPct: 100, ratePerHour: 0, allowedPerHour: 0, resetsAtMs: null, over: false },
      ],
    },
  };
  await page.route("**/api/machines", (route) => route.fulfill({ json: { machines: [cloud] } }));
  await goToApp(page);
  const panel = await openSettingsFromMenu(page, "devices");
  const list = panel.getByTestId("node-cloud-pace-cloud-1");
  await expect(list).toBeVisible({ timeout: 15_000 });
  await expect(list).toContainText("acct-a");
  await expect(list).toContainText("27%");
  await expect(list).toContainText("ne spende 11 punti all'ora");
  await expect(list).not.toContainText("pt/h");
  await expect(list).toContainText("acct-b: esaurito");
  await expect(panel.getByTestId("node-cloud-pace-note-cloud-1")).toContainText("quelle urgenti e dei clienti passano");
  await page.screenshot({ path: "test-results/node-cloud-pace.png" });
});
