/**
 * THE SIGNING KEY ASKS FOR THE PERSON ONLY WHEN THE PERSON ASKED (PERSONKEY-ALARM-01).
 *
 * An app whose key was made and never registered used to call the paired phone at every launch, and left «the
 * phone did not approve» across the top of the window: over the traffic lights, pushing the whole app down, with
 * no way to close it (22/12). Here: a server with no key means a silent start; a refused action brings a notice
 * in the sidebar, in the place of the update notices; its button opens the dialog that waits for the phone; an
 * expired wait can be closed and does not come back. A key the server trusts and this app lacks is still an alarm.
 *
 * The shell is faked by `helpers/fake-tauri-shell.ts`. @covers PERSONKEY-ALARM-01
 * @covers PERSON-GESTURE-01
 */
import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { openTopic } from "./helpers";
import { createTopic, deleteTopic } from "./helpers/api-fixtures";
import { fakeTauriShell } from "./helpers/fake-tauri-shell";
import { noticeDetail, noticePanel, openNotices } from "./helpers/system-notice";

hermetic(test);

/** 64 raw bytes: the shape of a Secure Enclave key, the one only the phone can approve. */
const LOCAL_KEY = Buffer.alloc(64, 7).toString("base64");

/** The shell of a Mac that HAS its key, and what the server holds. Counts the registrations sent. */
async function macWithKey(page: Page, server: { enrolled: boolean; fingerprint: string | null }) {
  const posts: string[] = [];
  await fakeTauriShell(page, (key: string) => (cmd: string) => {
    if (cmd === "person_key_status") return { state: "ok", remedy: null, managed: false };
    if (cmd === "person_public_key") return key;
    return null;
  }, LOCAL_KEY);
  await page.route("**/api/person-key", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { ...server, codeChannel: false } });
    posts.push(route.request().postData() ?? "");
    return route.fulfill({ status: 403, json: { error: "the phone approves it" } });
  });
  await page.route("**/api/app-settings", (route) =>
    route.request().method() === "PUT" ? route.fulfill({ status: 403, json: { error: "only the person", code: "person_only" } }) : route.continue());
  return posts;
}

async function start(page: Page) {
  const asked = page.waitForResponse((r) => r.url().endsWith("/api/person-key"));
  await page.goto("/");
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first()).toBeVisible({ timeout: 15_000 });
  await asked;
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

/** A refused write: what the person just chose carries `personGesture`, what the app sends by itself does not. */
const refusedAction = (page: Page, personGesture = true) =>
  page.evaluate((mark) => {
    const init = { method: "PUT", body: "{}", ...(mark ? { personGesture: true } : {}) };
    return fetch("/api/app-settings", init).then((r) => r.status);
  }, personGesture);
const anything = (page: Page) => page.locator('[data-testid^="person-key"]');

for (const width of [375, 1440]) {
  test(`a server with no key: silent start, then offer, wait, expired and closed at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    const name = `key-notice-${Date.now()}`;
    const topic = width < 768 ? { id: (await createTopic(request, name)).id, name } : null;
    await page.clock.install();
    const posts = await macWithKey(page, { enrolled: false, fingerprint: null });
    await start(page);
    expect(posts, "nobody is asked at start").toHaveLength(0);
    await expect(anything(page)).toHaveCount(0);
    // On a narrow window a chat in front closes the drawer: the notice must be reachable without it.
    if (topic) {
      await openTopic(page, new RegExp(topic.name));
      await expect(page.locator("[data-drawer]").first()).toHaveAttribute("data-drawer", "closed");
    }

    // A write the app sent by itself is refused: nothing for the person.
    const questions: string[] = [];
    page.on("request", (r) => { if (r.url().endsWith("/api/person-key")) questions.push(r.method()); });
    expect(await refusedAction(page, false)).toBe(403);
    expect(questions, "an automatic write does not even ask about the key").toHaveLength(0);
    await expect(anything(page)).toHaveCount(0);

    // An action is refused: the notice, reachable with the sidebar open (1440) and closed (375).
    expect(await refusedAction(page)).toBe(403);
    const notice = page.getByTestId("person-key-notice");
    await expect(notice).toBeInViewport();
    expect((await notice.boundingBox())!.y, "at the foot of the window, never over its title bar").toBeGreaterThan(450);
    expect(posts, "the notice alone asks nobody").toHaveLength(0);

    await openNotices(page);
    await page.getByTestId("person-key-action").click();
    const dialog = page.getByTestId("person-key-dialog");
    await expect(dialog).toHaveAttribute("data-step", "phone");
    await expect(page.getByTestId("person-key-fingerprint")).toHaveText(/^([0-9a-f]{4} ){3}[0-9a-f]{4}$/);
    expect(posts).toHaveLength(1);

    await page.clock.fastForward(130_000);
    await expect(dialog).toHaveAttribute("data-step", "phone_expired");
    await page.getByTestId("person-key-retry").click();
    await expect(dialog).toHaveAttribute("data-step", "phone");
    await page.clock.fastForward(130_000);
    await expect(dialog).toHaveAttribute("data-step", "phone_expired");

    await page.getByTestId("person-key-close").click();
    await expect(anything(page)).toHaveCount(0);
    const sent = posts.length;
    await refusedAction(page);
    await page.clock.fastForward(60_000);
    await expect(anything(page), "closed, it does not come back by itself").toHaveCount(0);
    expect(posts).toHaveLength(sent);
    if (topic) await deleteTopic(request, topic.id).catch(() => {});
  });
}

test("the server trusts another key: an alarm in the sidebar that pushes nothing and closes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const posts = await macWithKey(page, { enrolled: true, fingerprint: "0123456789abcdef" });
  await start(page);
  const notice = page.getByTestId("person-key-notice");
  await expect(notice).toBeInViewport();
  const sidebar = page.locator('[aria-label="Topics sidebar"]:visible').first();
  const [n, s] = [(await notice.boundingBox())!, (await sidebar.boundingBox())!];
  expect(s.y, "the app is not pushed down").toBe(0);
  expect(n.x).toBeGreaterThanOrEqual(s.x);
  expect(n.x + n.width).toBeLessThanOrEqual(s.x + s.width);
  expect(posts, "an alarm asks nobody").toHaveLength(0);
  // With the sidebar closed it moves under the panes: still there, still at the foot.
  await page.keyboard.press("ControlOrMeta+b");
  await expect.poll(async () => (await sidebar.boundingBox())?.x ?? -1).toBeLessThan(0);
  await expect(page.locator("[data-update-slot-main]").getByTestId("person-key-notice")).toBeInViewport();
  await openNotices(page);
  await noticePanel(page).screenshot({ path: test.info().outputPath("key-notice.png") });
  await noticeDetail(page, "key").getByRole("button", { name: "Chiudi", exact: true }).click();
  await expect(anything(page)).toHaveCount(0);
});

test("the paired phone reads the request and approves that key", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let ask: (() => void) | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    ws.connectToServer();
    ask = () => ws.send(JSON.stringify({ type: "person-key:enroll-requested", fingerprint: "0123456789abcdef" }));
  });
  const approved: unknown[] = [];
  await page.route("**/api/person-key/approve", (route) => {
    approved.push(route.request().postDataJSON());
    return route.fulfill({ json: { approved: true } });
  });
  await page.goto("/");
  await expect(page.locator('[data-testid="mobile-chrome-bar"]:visible').first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => ask !== null).toBe(true);
  ask!();
  await expect(page.getByTestId("person-key-approve-fingerprint")).toHaveText("0123 4567 89ab cdef");
  await page.screenshot({ path: "test-results/visual-proof/person-key-approve-375.png" });
  await page.getByRole("dialog", { name: "Registrare la chiave del Mac?" }).getByRole("button").last().click();
  await expect.poll(() => approved).toEqual([{ fingerprint: "0123456789abcdef" }]);
  await expect(page.getByRole("dialog", { name: "Registrare la chiave del Mac?" })).toHaveCount(0);
});

test("a request that arrives while the notice is still on its way is shown when it lands", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let ask: (() => void) | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    ws.connectToServer();
    ask = () => ws.send(JSON.stringify({ type: "person-key:enroll-requested", fingerprint: "0123456789abcdef" }));
  });
  let land = () => {};
  const held = new Promise<void>((done) => { land = done; });
  let asked = false;
  await page.route(/\/assets\/PersonKeyNotice-[^/]*\.js/, async (route) => { asked = true; await held; await route.continue(); });
  await page.goto("/");
  await expect(page.locator('[data-testid="mobile-chrome-bar"]:visible').first()).toBeVisible({ timeout: 15_000 });
  // The app asks for its code by itself, before anything needs it.
  await expect.poll(() => asked && ask !== null).toBe(true);
  ask!();
  await expect(page.getByTestId("person-key-approve-fingerprint")).toHaveCount(0);
  land();
  await expect(page.getByTestId("person-key-approve-fingerprint")).toHaveText("0123 4567 89ab cdef");
});

test("closed while it prepares the key and opened again: the late answer starts nothing", async ({ page }) => {
  await page.clock.install();
  const posts = await macWithKey(page, { enrolled: false, fingerprint: null });
  await start(page);
  await refusedAction(page);
  // From here the question about the key is held, one release per attempt.
  const held: Array<() => void> = [];
  await page.route("**/api/person-key", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await new Promise<void>((go) => held.push(go));
    await route.fulfill({ json: { enrolled: false, fingerprint: null, codeChannel: false } });
  });
  const dialog = page.getByTestId("person-key-dialog");
  await openNotices(page);
  await page.getByTestId("person-key-action").click();
  await expect(dialog).toHaveAttribute("data-step", "working");
  await expect.poll(() => held.length).toBe(1);
  await page.getByTestId("person-key-close").click();
  await expect(dialog).toHaveCount(0);
  held[0]!();
  await page.clock.fastForward(20_000);
  await expect(anything(page)).toHaveCount(0);
  expect(posts, "closed: the phone is not called").toHaveLength(0);

  // Ten minutes later the offer is back, and a second attempt runs clean of the first.
  await page.clock.fastForward(10 * 60_000);
  const refused = refusedAction(page);
  await expect.poll(() => held.length).toBeGreaterThan(1);
  held.slice(1).forEach((go) => go());
  expect(await refused).toBe(403);
  const before = held.length;
  await openNotices(page);
  await page.getByTestId("person-key-action").click();
  await expect.poll(() => held.length).toBeGreaterThan(before);
  held.slice(before).forEach((go) => go());
  await expect(dialog).toHaveAttribute("data-step", "phone");
  expect(posts).toHaveLength(1);
});

// @covers PERSON-SIG-12
test("the Mac reads the phone's request and approves that passkey", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let ask: (() => void) | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    ws.connectToServer();
    ask = () => ws.send(JSON.stringify({ type: "person-key:enroll-requested", fingerprint: "0123456789abcdef", kind: "passkey" }));
  });
  await macWithKey(page, { enrolled: true, fingerprint: createHash("sha256").update(Buffer.from(LOCAL_KEY, "base64")).digest("hex").slice(0, 16) });
  const approved: unknown[] = [];
  await page.route("**/api/person-passkey/approve", (route) => {
    approved.push(route.request().postDataJSON());
    return route.fulfill({ json: { approved: true } });
  });
  await start(page);
  await expect.poll(() => ask !== null).toBe(true);
  ask!();
  await expect(page.getByTestId("person-key-approve-fingerprint")).toHaveText("0123 4567 89ab cdef");
  await page.screenshot({ path: "test-results/visual-proof/person-passkey-approve-1440.png" });
  await page.getByRole("dialog", { name: "Registrare la passkey del telefono?" }).getByRole("button").last().click();
  await expect.poll(() => approved).toEqual([{ fingerprint: "0123456789abcdef" }]);
});
