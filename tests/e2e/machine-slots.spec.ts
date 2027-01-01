import { test, expect } from "./fixtures/test-fixtures";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { openSettingsFromMenu } from "./helpers/user-menu";

hermetic(test);

/**
 * «CARDS AT ONCE» ON A PAIRED NODE (card cbf3b91d).
 *
 * The Machines section shows one number field per node; typing a value and
 * leaving the field sends `PATCH /api/machines/:id { slots }`.
 * @covers MACHINE-02
 */
test("the Machines section declares how many cards a node runs at once", async ({ page }) => {
  const node = {
    id: "pc-1", name: "PC", hostname: "pc:1", arch: "", platform: "", daemonVersion: "0.0.0",
    status: "online", lastHeartbeatAt: "", lastSeenAt: "", acknowledgedWarnings: {},
    baseUrl: "https://pc.local", slots: null, createdAt: "", updatedAt: "",
  };
  const patches: unknown[] = [];
  await page.route("**/api/machines", (route) => route.fulfill({ json: { machines: [node] } }));
  await page.route("**/api/machines/pc-1", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    patches.push(route.request().postDataJSON());
    await route.fulfill({ json: { ...node, slots: 4 } });
  });
  await goToApp(page);
  const panel = await openSettingsFromMenu(page, "devices");
  const field = panel.getByTestId("node-slots-pc-1");
  await expect(field).toBeVisible({ timeout: 15_000 });
  await field.fill("4");
  await field.blur();
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ slots: 4 });
});

/**
 * The cloud row: its chosen limit is shown, it takes more than a computer's 8,
 * and an emptied field saves «no limit», never 0.
 * @covers MACHINE-83
 */
test("the cloud row shows its limit and an emptied field saves no limit", async ({ page }) => {
  const cloud = {
    id: "cloud-1", name: "Cloud Claude", hostname: "claude-cloud", arch: "", platform: "", daemonVersion: "0.0.0",
    status: "online", lastHeartbeatAt: "", lastSeenAt: "", acknowledgedWarnings: {},
    baseUrl: "claude-cloud://", slots: 8 as number | null, createdAt: "", updatedAt: "",
  };
  const view = () => ({ ...cloud, cloud: { liveSessions: 3, slots: cloud.slots ?? 32, slotsReason: null, offReason: null } });
  const patches: unknown[] = [];
  await page.route("**/api/machines", (route) => route.fulfill({ json: { machines: [view()] } }));
  await page.route("**/api/machines/cloud-1", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const body = route.request().postDataJSON() as { slots: number | null };
    patches.push(body);
    cloud.slots = body.slots;
    await route.fulfill({ json: view() });
  });
  await goToApp(page);
  const panel = await openSettingsFromMenu(page, "devices");
  const field = panel.getByTestId("node-slots-cloud-1");
  const seats = panel.getByTestId("node-cloud-seats-cloud-1");
  await expect(field).toHaveValue("8", { timeout: 15_000 });
  await expect(field).toHaveAttribute("max", "32");
  await expect(seats).toContainText("8");
  const shots = process.env.SHOTS_DIR;
  if (shots) await panel.getByTestId("settings-page-nodes").screenshot({ path: `${shots}/cloud-limit-8.png` });
  if (shots) await page.screenshot({ path: `${shots}/settings-limit-8.png` });
  await field.fill("");
  await field.blur();
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ slots: null });
  await expect(seats).toContainText("32");
  await expect(field).toHaveValue("");
  if (shots) await panel.getByTestId("settings-page-nodes").screenshot({ path: `${shots}/cloud-no-limit.png` });
  if (shots) await page.screenshot({ path: `${shots}/settings-no-limit.png` });
});
