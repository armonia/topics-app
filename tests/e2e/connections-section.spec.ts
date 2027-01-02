/**
 * ACCESS section (card 3f468723, CONN-03): Settings lists the registered
 * connections with their state and the time of the last check. The rows are
 * created through the API with commands that always pass or always fail.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { E2E_BASE, E2E_DATA_DIR } from "./helpers/test-server";
import { openHomePanel } from "./helpers/user-menu";

hermetic(test);

// Adding and renewing are the person's: the mark the interface sends.
const PERSON = { "X-Topics-Action-Origin": "interface" };

for (const width of [375, 768, 1440, 3440]) {
// A unique tag per attempt: a retry must not meet the rows of the first one.
const tag = `${width}-${Math.random().toString(36).slice(2, 7)}`;
test(`the Access section lists each connection with state and last check at ${width}px`, async ({ page, request }) => {
  await page.setViewportSize({ width, height: 900 });
  test.info().annotations.push({ type: "spec", description: "CONN-03" });
  const add = (name: string, check: string) =>
    request.post(`${E2E_BASE}/api/connections`, {
      headers: PERSON,
      data: { name, kind: "cli-token", checkCommand: [check], renewCommand: ["true"], usedBy: "e2e" },
      ignoreHTTPSErrors: true,
    });
  for (const [name, check] of [[`E2E ok ${tag}`, "true"], [`E2E broken ${tag}`, "false"]]) {
    const res = await add(name, check);
    expect(res.ok()).toBeTruthy();
    const { connection } = (await res.json()) as { connection: { id: string } };
    // The Renew button's route also runs the check, which stamps the last check time.
    await request.post(`${E2E_BASE}/api/connections/${connection.id}/renew`, { headers: PERSON, ignoreHTTPSErrors: true });
  }

  await goToApp(page);
  const panel = await openHomePanel(page, "connections");
  const rows = panel.getByTestId("connection-row");
  await expect(rows.filter({ hasText: `E2E ok ${tag}` }).getByTestId("connection-status")).toHaveText("Valida");
  await expect(rows.filter({ hasText: `E2E broken ${tag}` }).getByTestId("connection-status")).toContainText("Scaduta, riprovo alle");
  await expect(rows.filter({ hasText: `E2E ok ${tag}` }).getByTestId("connection-last-check")).toContainText("Ultimo controllo");
  await expect(rows.first().getByTestId("connection-renew")).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `test-results/visual-proof/connections-section-${width}.png` });
});
}

// CONN-05: the person answers a request from Settings; CONN-03: a row is added from the form.
test("a request is approved or refused from the Access section and a row is added from the form", async ({ page, request }) => {
  const tag = Math.random().toString(36).slice(2, 7);
  const mk = async (name: string) => {
    const res = await request.post(`${E2E_BASE}/api/connections`, {
      headers: PERSON,
      data: { name, kind: "cli-token", checkCommand: ["true"], renewCommand: ["true"], usedBy: "e2e" },
      ignoreHTTPSErrors: true,
    });
    return ((await res.json()) as { connection: { id: string } }).connection.id;
  };
  const approveName = `E2E approve ${tag}`;
  const refuseName = `E2E refuse ${tag}`;
  const [approveId, refuseId] = [await mk(approveName), await mk(refuseName)];
  const file = join(E2E_DATA_DIR, "connection-requests.json");
  mkdirSync(E2E_DATA_DIR, { recursive: true });
  let prev: unknown[] = [];
  try { prev = JSON.parse(readFileSync(file, "utf-8")) as unknown[]; } catch { /* none yet */ }
  const open = (id: string, service: string) => ({ id: `req-${id}`, connectionId: id, service, account: null, status: "pending", createdAt: new Date().toISOString(), resolvedAt: null });
  writeFileSync(file, JSON.stringify([...prev, open(approveId, approveName), open(refuseId, refuseName)]));

  await goToApp(page);
  const panel = await openHomePanel(page, "connections");
  const card = (name: string) => panel.getByTestId("connection-request").filter({ hasText: name });
  await expect(card(approveName)).toBeVisible();
  await expect(card(approveName).getByTestId("connection-request-other")).toHaveCount(0);
  await card(approveName).getByTestId("connection-request-approve").click();
  await expect(card(approveName)).toHaveCount(0);
  await card(refuseName).getByTestId("connection-request-refuse").click();
  await expect(card(refuseName)).toHaveCount(0);

  const added = `E2E added ${tag}`;
  await panel.getByTestId("connection-add-name").fill(added);
  await panel.getByTestId("connection-add-check").fill("true");
  await panel.getByTestId("connection-add-renew").fill("true");
  await panel.getByTestId("connection-add-submit").click();
  await expect(panel.getByTestId("connection-row").filter({ hasText: added })).toBeVisible();
});

test("a refusal for lack of signature says so", async ({ page }) => {
  test.info().annotations.push({ type: "spec", description: "CONN-06" });
  await page.route("**/api/connections", (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 403, json: { error: "refused", code: "person_only" } })
    : route.fallback());

  await goToApp(page);
  await openHomePanel(page, "connections");
  const form = page.getByTestId("connection-add-form");
  await form.getByTestId("connection-add-name").fill("signature");
  await form.getByTestId("connection-add-check").fill("true");
  await form.getByTestId("connection-add-renew").fill("true");
  await form.getByTestId("connection-add-submit").click();
  await expect(form.getByRole("alert")).toContainText(/signature|firma/i);
});

// CONN-07: a pasted list of four adds the two good ones and says why not the other two.
for (const [width, colorScheme] of [[390, "light"], [390, "dark"], [1440, "light"], [1440, "dark"]] as const) {
  test(`a pasted list of accesses is previewed and added at ${width}px, ${colorScheme}`, async ({ page, request }) => {
    test.info().annotations.push({ type: "spec", description: "CONN-07" });
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme });
    const tag = Math.random().toString(36).slice(2, 6);
    const item = (name: string) => ({ name, kind: "cli-token", checkCommand: ["true"], renewCommand: ["true"] });
    const present = `Example mail ${tag}`;
    const res = await request.post(`${E2E_BASE}/api/connections`, { headers: PERSON, data: item(present), ignoreHTTPSErrors: true });
    expect(res.ok()).toBeTruthy();
    const list = [item(`Example cloud ${tag}`), item(`Example registry ${tag}`), { ...item(""), name: undefined }, item(present)];

    await goToApp(page);
    const panel = await openHomePanel(page, "connections");
    const form = panel.getByTestId("connection-add-form");
    await form.getByRole("tab", { name: "Incolla un elenco" }).click();
    await form.getByTestId("connection-paste-text").fill(JSON.stringify(list, null, 2));
    const entries = form.getByTestId("connection-paste-entry");
    await expect(entries).toHaveText([
      `Example cloud ${tag}`,
      `Example registry ${tag}`,
      "Voce 3: manca il nome",
      `${present}: c'è già un accesso con questo nome`,
    ]);
    const submit = form.getByTestId("connection-paste-submit");
    await expect(submit).toHaveText("Aggiungi 2 accessi");
    await page.evaluate(() => document.fonts.ready);
    await submit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/visual-proof/connections-paste-${width}-${colorScheme}.png` });

    await submit.click();
    await expect(form.getByTestId("connection-paste-outcome")).toHaveText("Aggiunti: 2. Non aggiunti: 2.");
    for (const name of [`Example cloud ${tag}`, `Example registry ${tag}`]) {
      await expect(panel.getByTestId("connection-row").filter({ hasText: name })).toBeVisible();
    }
    // What was not added stays in the field.
    const left = JSON.parse(await form.getByTestId("connection-paste-text").inputValue()) as { name?: string }[];
    expect(left.map((e) => e.name)).toEqual([undefined, present]);
    await submit.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `test-results/visual-proof/connections-paste-after-${width}-${colorScheme}.png` });
  });
}
