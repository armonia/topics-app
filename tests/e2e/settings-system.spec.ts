/**
 * THE SYSTEM PAGE OF SETTINGS (openspec settings, SETPAGE-13).
 *
 * The readings are faked at the edge (the server's answers), so each entry is
 * opened by its address, pressed, and read back; what it sends is read from the
 * request. Without the usage hub first, then with the fake one.
 *
 * @covers SETPAGE-13
 */
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { hermetic } from "./fixtures/hermetic";
import { goToApp } from "./helpers";
import { startFakeHub, type FakeHub } from "./helpers/fake-hub";
import { E2E_BASE } from "./helpers/test-server";
import { VIDEO_ON } from "./video-evidence";

hermetic(test);
test.use({ video: VIDEO_ON });
test.describe.configure({ mode: "serial", timeout: 90_000 });

const SHOTS = process.env.SETTINGS_SHOTS_DIR ?? "";
const GB = 1024 ** 3;
const json = (body: unknown, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
const AT = "2026-01-01T10:00:00.000Z";
const LONG = "Gruppo 1, un terminale con un nome lunghissimo che non sta in una riga di nessuno schermo";

const terminals = () => [
  { id: "topics:t1", source: "topics", title: "dev:client", command: "vite", cwd: "/work/website", tty: null, busy: true, sessionId: "t1" },
  { id: "tmux:%8", source: "tmux", title: LONG, command: "sh", cwd: "/work/restaurant", tty: null, busy: null },
  ...Array.from({ length: 28 }, (_, i) => ({ id: `terminal:ttys0${10 + i}`, source: "terminal", title: `Prova ${i + 1}`, command: "zsh", cwd: "/work/trip", tty: `/dev/ttys0${10 + i}`, busy: null })),
];

const disk = () => ({
  state: { measuring: false, entries: [{ id: "build-cache", label: "Build cache", effect: "rebuild", command: "cargo clean", shownOnly: null, bytes: 4 * GB, measuredAt: AT }] },
  machines: {
    map: {
      scanner: true, measuring: false, paused: false, measuredAt: AT,
      volumes: [{ mount: "/", totalBytes: 500 * GB, freeBytes: 64 * GB, usedBytes: 436 * GB, uses: [{ use: "games", bytes: 100 * GB, partial: false, folders: [] }], unmeasuredBytes: 336 * GB, overcountBytes: 0, grownBytes: 3 * GB, unmeasuredGrownBytes: GB, sinceHours: 24 }],
      growth: [{ path: "/work/website/target", use: "games", bytes: 2 * GB, sinceHours: 24, writer: { project: "website" } }],
    },
    peers: [],
  },
});

interface Stage {
  problems: unknown[];
  terminals: unknown[];
  /** Every path asked for, to prove what is not read. */
  asked: string[];
  sent: Array<{ path: string; body: unknown }>;
  cleared: string[];
  down: Set<string>;
  /** Models the server ran without knowing their price: Health counts them as a problem. */
  unpriced: string[];
}

async function stage(page: Page, hub: boolean): Promise<Stage> {
  const s: Stage = { problems: [{ id: "tool-down:linear", type: "nuovo-tipo", severity: "error", sentence: "Uno strumento non risponde: serve un nuovo accesso.", destination: { section: "tools" } }], terminals: terminals(), asked: [], sent: [], cleared: [], down: new Set(), unpriced: [] };
  page.on("request", (r) => s.asked.push(new URL(r.url()).pathname));
  const answer = (pattern: string | RegExp, key: string, body: () => unknown) =>
    page.route(pattern, (r) => r.fulfill(s.down.has(key) ? json({ error: "down" }, 500) : json(body())));
  await answer("**/api/system/agents-health*", "health", () => ({ problems: s.problems }));
  await answer("**/api/system/health", "services", () => ({ checkedAt: AT, subsystems: [{ id: "server", state: "ok", reason: "ready", params: { seconds: 5400 } }, { id: "database", state: "ok", reason: "database-readable", params: { sizeKb: 2048 } }, { id: "watcher", state: "ok", reason: "watching", params: { projects: 4 } }] }));
  // The real answer, but for the models without a price: this server remembers those of every spec before this one.
  await page.route("**/api/system/status", async (r) => {
    const res = await r.fetch();
    const body = await res.json() as { server: Record<string, unknown> };
    await r.fulfill({ response: res, json: { ...body, server: { ...body.server, unpricedModels: s.unpriced } } });
  });
  await answer("**/api/live-terminals", "terminals", () => ({ terminals: s.terminals }));
  await page.route("**/api/live-terminals/*/screen", (r) => r.fulfill(json({ text: "VITE pronto\n$ " })));
  await page.route("**/api/live-terminals/*/send", (r) => { s.sent.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() }); return r.fulfill(json({ ok: true })); });
  await answer("**/api/disk-space", "disk", () => disk().state);
  await answer("**/api/disk-space/machines", "disk", () => disk().machines);
  await page.route("**/api/disk-space/entries/*/clear", (r) => { s.cleared.push(new URL(r.request().url()).pathname); return r.fulfill(json(disk().state)); });
  await page.route("**/api/agent-tools", (r) => r.fulfill(json({ mcp: [{ name: "a" }, { name: "b" }], skills: [{ name: "c" }], clis: [], channels: [] })));
  await page.route("**/api/memory-stores", (r) => r.fulfill(json({ stores: [{ id: "one" }, { id: "two" }, { id: "three" }] })));
  if (!hub) {
    await page.route("**/api/hub-live*", (r) => r.fulfill(json({})));
    await page.route("**/api/hub/**", (r) => r.fulfill({ status: 404, body: "" }));
    await page.route("**/api/switchboard/**", (r) => r.fulfill({ status: 404, body: "" }));
  }
  return s;
}

async function openSystem(page: Page, entry?: string) {
  await page.evaluate((hash) => {
    window.location.hash = hash;
    window.dispatchEvent(new CustomEvent("topics:open-utility", { detail: { type: "settings" } }));
  }, `#impostazioni/system${entry ? `/${entry}` : ""}`);
  await expect(page.getByTestId("settings-section-system")).toBeVisible({ timeout: 15_000 });
}

const spot = (page: Page, id: string) => page.locator(`[data-testid="settings-pane"] [data-setting="${id}"]`);
const jump = (page: Page, id: string) => page.getByTestId(`settings-system-jump-${id}`).click();

interface AxeWindow { axe: { run: (root: string) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown; failureSummary?: string }> }> }> } }

async function axeViolations(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: resolve(__dirname, "../../node_modules/axe-core/axe.min.js") });
  return page.evaluate(async () => {
    const { violations } = await (window as unknown as AxeWindow).axe.run('[data-testid="settings-section-system"]');
    return violations.flatMap((v) => v.nodes.slice(0, 3).map((n) => `${v.id}: ${String(n.target)} ${n.failureSummary ?? ""}`.slice(0, 260)));
  });
}

/** What sticks out of the page sideways, and the commands a finger cannot hit. */
async function geometry(page: Page, touch: boolean) {
  return page.getByTestId("settings-section-system").evaluate((root, finger) => {
    const box = root.getBoundingClientRect();
    const wide: string[] = [];
    const small: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      // Inside a strip or a box that scrolls on its own, standing past its edge is the point.
      const scrolled = el.parentElement?.closest('nav, pre, .overflow-x-auto, .truncate, [role="radiogroup"]');
      if (!scrolled && (r.right > box.right + 1 || r.left < box.left - 1)) wide.push(`${el.tagName} ${el.className.toString().slice(0, 80)}`);
      if (finger && el.matches('button, [role="radio"], [role="switch"], input') && r.height < 44 && !el.classList.contains("tap-expand") && el.getAttribute("role") !== "switch") small.push(`${el.tagName} ${el.dataset.testid ?? el.textContent?.slice(0, 30)} ${Math.round(r.height)}`);
    }
    return { wide: wide.slice(0, 5), small: small.slice(0, 8) };
  }, touch);
}

test.describe("without the usage hub", () => {
  test("SETPAGE-13: every entry has its address, and there is no Processes row", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stage(page, false);
    await goToApp(page);
    for (const id of ["health", "agentsJobs", "performance", "terminals", "diskSpace", "agentTools"]) {
      await openSystem(page, id);
      await expect(spot(page, id), id).toHaveAttribute("data-lit", "true");
      await expect(spot(page, id).locator("h2").first(), id).toBeInViewport();
      await expect(spot(page, id), id).not.toHaveAttribute("data-lit", "true");
    }
    await expect(spot(page, "processes")).toHaveCount(0);
    await expect(page.getByTestId("settings-system-jump-processes")).toHaveCount(0);
    await expect(page.getByTestId("settings-open-features")).toHaveCount(0);
  });

  test("SETPAGE-13i: a link to the first part shows the whole title of the page, under the bar", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stage(page, false);
    await goToApp(page);
    await openSystem(page, "health");
    await expect(spot(page, "health")).toHaveAttribute("data-lit", "true");
    await expect(spot(page, "health")).not.toHaveAttribute("data-lit", "true");
    const heading = page.getByTestId("settings-pane").getByRole("heading", { level: 1 });
    await expect(heading).toBeInViewport({ ratio: 1 });
    // On top of it there is the heading itself, not the bar.
    expect(await heading.evaluate((el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.left + 8, b.top + 2)); })).toBe(true);
  });

  test("SETPAGE-13b: health says each problem, leads there, and in one line when there is none", async ({ page }) => {
    const s = await stage(page, false);
    s.unpriced = ["modello-e2e"];
    await goToApp(page);
    await openSystem(page, "health");
    const problem = page.getByTestId("settings-health-problem");
    await expect(problem).toContainText("Uno strumento non risponde");
    await expect(page.getByTestId("settings-health-ok-database")).toBeVisible();
    // A model without a price is a problem too: alone, it is enough not to say that all is well.
    s.problems = [];
    await page.getByTestId("settings-health-recheck").click();
    await expect(problem).toHaveCount(0);
    await expect(page.getByTestId("settings-health-unpriced")).toContainText("modello-e2e");
    await expect(page.getByTestId("settings-health-clear")).toHaveCount(0);
    s.unpriced = [];
    await expect(async () => {
      await page.getByTestId("settings-health-recheck").click();
      await expect(page.getByTestId("settings-health-clear")).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId("settings-health-unpriced")).toHaveCount(0);
    await expect(problem).toHaveCount(0);
    s.problems = [{ id: "x", type: "nuovo-tipo", severity: "warning", sentence: "Il motore Rust va guardato.", destination: { section: "performance" } }];
    await page.getByTestId("settings-health-recheck").click();
    await page.getByTestId("settings-health-open").click();
    await expect(spot(page, "performance").locator("h2").first()).toBeInViewport();
  });

  test("SETPAGE-13h: without the hub the search has no Processes; a link to the jobs opens this page", async ({ page }) => {
    await stage(page, false);
    await page.goto("/lavori/finiti");
    await expect(spot(page, "agentsJobs").getByTestId("agents-jobs-filter-finished")).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
    const search = page.getByTestId("settings-search");
    await search.fill("memoria");
    await expect(page.getByTestId("settings-hit-performance")).toBeVisible();
    await expect(page.getByTestId("settings-hit-processes")).toHaveCount(0);
  });

  test("SETPAGE-13c: a reading that fails says so and is asked again", async ({ page }) => {
    const s = await stage(page, false);
    for (const key of ["health", "services", "terminals", "disk"]) s.down.add(key);
    await goToApp(page);
    await openSystem(page, "health");
    await expect(page.getByTestId("settings-health-retry")).toBeVisible();
    s.down.delete("health");
    await page.getByTestId("settings-health-retry").click();
    await expect(page.getByTestId("settings-health-problem")).toBeVisible();
    await jump(page, "terminals");
    await expect(page.getByTestId("settings-terminals-retry")).toBeVisible();
    s.down.delete("terminals");
    await page.getByTestId("settings-terminals-retry").click();
    await expect(page.getByTestId("live-terminals-group-tmux")).toBeVisible();
    await jump(page, "diskSpace");
    await expect(page.getByTestId("settings-disk-retry")).toBeVisible();
    s.down.delete("disk");
    await page.getByTestId("settings-disk-retry").click();
    await expect(page.getByTestId("disk-volume")).toBeVisible();
  });

  test("SETPAGE-13d: terminals are read only on screen; opening one shows its screen and writes into it", async ({ page }) => {
    const s = await stage(page, false);
    await page.setViewportSize({ width: 1440, height: 700 });
    await goToApp(page);
    await openSystem(page, "health");
    await expect(page.getByTestId("settings-health-problem")).toBeVisible();
    expect(s.asked.filter((p) => p === "/api/live-terminals")).toHaveLength(0);
    await jump(page, "terminals");
    // A long group shows its first rows and gives the others when asked.
    const shells = page.getByTestId("live-terminals-group-terminal").locator('[data-testid^="live-terminals-row-"]');
    await expect(shells).toHaveCount(6);
    await page.getByTestId("settings-terminals-more-terminal").click();
    await expect(shells).toHaveCount(28);
    const row = page.getByTestId("live-terminals-row-tmux:%8");
    await expect(row).toContainText("Gruppo 1");
    await row.click();
    await expect(page.getByTestId("live-terminals-screen")).toContainText("VITE pronto");
    const field = page.getByTestId("live-terminals-input");
    await field.fill("echo ciao");
    await field.press("Enter");
    await expect(field).toHaveValue("");
    expect(s.sent).toEqual([{ path: "/api/live-terminals/tmux%3A%258/send", body: { text: "echo ciao", enter: true } }]);
    await expect(page.getByTestId("settings-terminal-tab")).toHaveCount(1);
    s.terminals = [];
    await expect(page.getByTestId("live-terminals-empty")).toBeVisible({ timeout: 10_000 });
  });

  test("SETPAGE-13e: a site kept live is turned off, the disk frees an entry, the doors open their pages", async ({ page, request }) => {
    const s = await stage(page, false);
    // Through the server's copy of the settings, which the app follows.
    const envelope = (await (await request.get("/api/ui-state/settings")).json()) as { value?: Record<string, unknown> } | null;
    await request.put("/api/ui-state/settings", { data: { ...(envelope?.value ?? envelope), keepLiveSites: ["https://prova.example"] } });
    await goToApp(page);
    await openSystem(page, "performance");
    await expect(page.getByTestId("settings-figure-memory")).toBeVisible();
    await expect(page.getByTestId("settings-whole-disk")).toContainText("64");
    // What the menu's level said in its headline and its two halves.
    await expect(page.getByTestId("perf-machine-busy")).not.toBeEmpty();
    await expect(page.getByTestId("settings-split-agents")).toContainText(/\d/);
    await page.getByTestId("kept-site-forget").click();
    await expect(page.getByTestId("kept-site")).toHaveCount(0);
    await expect(page.getByTestId("settings-sites-empty")).toBeVisible();
    const eviction = page.getByTestId("perf-native-pane-memory");
    const before = await eviction.getAttribute("aria-checked");
    await eviction.click();
    await expect(eviction).not.toHaveAttribute("aria-checked", before!);
    await jump(page, "diskSpace");
    await expect(page.getByTestId("disk-growth")).toContainText("/work/website/target");
    await page.getByTestId("disk-entry-clear").click();
    await expect.poll(() => s.cleared).toEqual(["/api/disk-space/entries/build-cache/clear"]);
    await jump(page, "agentTools");
    await expect(page.getByTestId("topics-menu-agent-tools-fact")).toHaveText("2 server · 1 skill");
    await expect(page.getByTestId("settings-open-memory-fact")).toHaveText("3 archivi");
    await page.getByTestId("settings-open-log").click();
    await expect(page.getByTestId("system-pane")).toBeVisible();
    await expect(page.getByTestId("system-nav-log")).toHaveAttribute("aria-current", "page");
  });

  for (const [width, height] of [[390, 844], [834, 1112], [1440, 900], [3440, 1440]] as const) {
    test(`SETPAGE-13f: ${width} wide, light and dark: nothing out sideways, nothing for axe`, async ({ browser }) => {
      const touch = width < 1000;
      const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, isMobile: width < 500, baseURL: test.info().project.use.baseURL });
      const page = await context.newPage();
      await stage(page, false);
      await goToApp(page);
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        await openSystem(page, "health");
        await expect(page.getByTestId("settings-health-problem")).toBeVisible();
        for (const id of ["performance", "terminals", "diskSpace", "agentTools"]) await jump(page, id);
        await expect(page.getByTestId("disk-volume")).toBeAttached();
        await expect(page.getByTestId("live-terminals-group-tmux")).toBeAttached();
        const seen = await geometry(page, touch);
        expect(seen.wide, `${width} ${scheme}: out sideways`).toEqual([]);
        expect(seen.small, `${width} ${scheme}: under a finger`).toEqual([]);
        expect(await axeViolations(page), `${width} ${scheme}: axe`).toEqual([]);
        if (SHOTS && (width === 390 || width === 1440)) await shoot(page, width, scheme);
      }
      await context.close();
    });
  }
});

/** One picture per part, as the eye meets it. */
async function shoot(page: Page, width: number, scheme: string) {
  for (const id of ["health", "agentsJobs", "performance", "terminals", "diskSpace", "agentTools"]) {
    await jump(page, id);
    await expect(spot(page, id).locator("h2").first()).toBeInViewport();
    await expect(spot(page, id), "the light of a search is not part of the picture").not.toHaveAttribute("data-lit", "true");
    await expect(page.getByTestId(`settings-system-jump-${id}`)).toHaveAttribute("aria-current", "location");
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${SHOTS}/sistema-${id}-${width}-${scheme}.png` });
  }
}

test.describe("with the usage hub", () => {
  let hub: FakeHub | null = null;
  test.beforeAll(async ({ request }) => {
    hub = await startFakeHub(undefined, { jobs: true });
    // The server reads the hub on its own beat: the page is opened once it has.
    await expect.poll(async () => {
      const snap = (await (await request.get(`${E2E_BASE}/api/hub-live`)).json()) as Record<string, { data?: unknown[] }>;
      return Array.isArray(snap.pace?.data) ? snap.pace.data.length : -1;
    }, { timeout: 30_000 }).toBe(3);
  });
  test.afterAll(async () => { await hub?.close(); });

  test("SETPAGE-13g: Processes has its row, the queue gives up a job, the features have their figure", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stage(page, true);
    await goToApp(page);
    await openSystem(page, "processes");
    await expect(spot(page, "processes")).toHaveAttribute("data-lit", "true", { timeout: 30_000 });
    await expect(page.getByTestId("settings-open-features")).toBeVisible();
    await jump(page, "agentsJobs");
    await page.getByTestId("agents-jobs-filter-waiting").click();
    const withdraw = page.getByTestId("agents-jobs-withdraw").first();
    await expect(withdraw).toBeVisible({ timeout: 30_000 });
    await withdraw.click();
    await expect.poll(() => hub!.withdrawn.length).toBe(1);
    if (SHOTS) {
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
        await openSystem(page, "health");
        await jump(page, "agentsJobs");
        await page.screenshot({ path: `${SHOTS}/sistema-agentsJobs-hub-1440-${scheme}.png` });
        await jump(page, "processes");
        await page.screenshot({ path: `${SHOTS}/sistema-processes-hub-1440-${scheme}.png` });
      }
    }
    await jump(page, "processes");
    await page.getByTestId("settings-open-processes").click();
    await expect(page.getByTestId("machine-processes")).toBeVisible({ timeout: 15_000 });
  });
});
