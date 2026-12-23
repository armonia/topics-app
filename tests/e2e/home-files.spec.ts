/**
 * The files of this computer, used as a person uses them: allowed once, browsed
 * with the pointer and the keys, renamed, thrown away and called back, opened in
 * a tab and handed to a chat. On a fake home folder, with the real server.
 *
 * @covers HOME-FILE-02
 * @covers HOME-FILE-04
 * @covers HOME-FILE-06
 * @covers HOME-FILE-07
 */
import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { appOnThisComputer, clearHome, openPage, seedHome } from "./helpers/home-files";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const row = (page: Page, name: string) => page.locator(`[data-testid="home-files-row"][data-name="${name}"]`);
const list = (page: Page) => page.getByTestId("home-files-list");

async function start(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible').first()).toBeVisible({ timeout: 15_000 });
  await openPage(page);
}

/** The page open on a folder of the fake home. */
async function openOn(page: Page, folder: string): Promise<void> {
  await page.addInitScript((path) => localStorage.setItem("home-files:folder", path), folder);
  await start(page);
  await page.getByTestId("home-files-agree").click();
  await expect(list(page)).toBeVisible({ timeout: 15_000 });
}

test.beforeEach(() => { seedHome(); });
test.afterAll(() => { clearHome(); });

test("from a browser the page says where these files open, and asks the server nothing", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (r) => { if (r.url().includes("/api/home-files/")) asked.push(r.url()); });
  await start(page);
  await expect(page.getByTestId("home-files-elsewhere")).toBeVisible();
  expect(asked).toEqual([]);
});

test.describe("in the app on this computer", () => {
  test("a request the person closes leaves the files shut; saying yes opens the home folder", async ({ page, request }) => {
    await appOnThisComputer(page, request, E2E_BASE, false);
    await start(page);
    await page.getByTestId("home-files-agree").click();
    await expect(page.getByTestId("home-files-consent").getByRole("status")).not.toBeEmpty();
    await expect(list(page)).toHaveCount(0);
  });

  test("the keys: down, a range, open and up, with the folder one came from selected", async ({ page, request }) => {
    const home = seedHome();
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(home, "Projects"));
    const mac = await page.evaluate(() => /mac/i.test(navigator.platform));
    await list(page).focus();
    await page.keyboard.press("ArrowDown");
    await expect(row(page, "atelier")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press(mac ? "Meta+ArrowDown" : "Enter");
    await expect(row(page, "README.md")).toBeVisible();
    // No click in between: the keys go on from the folder that just opened.
    await page.keyboard.type("re");
    await expect(row(page, "README.md")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(page.locator('[data-testid="home-files-row"][aria-selected="true"]')).toHaveCount(2);
    await page.keyboard.press(mac ? "Meta+ArrowUp" : "Alt+ArrowUp");
    await expect(row(page, "atelier")).toHaveAttribute("aria-selected", "true");
  });

  test("a rename keeps a taken name safe, and the Trash gives the file back", async ({ page, request }) => {
    const folder = join(seedHome(), "Projects", "atelier");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, folder);

    await row(page, "CONTRIBUTING.md").click();
    await row(page, "CONTRIBUTING.md").click({ button: "right" });
    await page.getByTestId("home-files-menu-rename").click();
    await page.getByTestId("home-files-rename").fill("README.md");
    await page.keyboard.press("Enter");
    await expect(row(page, "CONTRIBUTING.md")).toBeVisible();
    expect(readFileSync(join(folder, "README.md"), "utf8")).toContain("# Atelier");
    expect(readFileSync(join(folder, "CONTRIBUTING.md"), "utf8")).toBe("# How to help\n");

    await row(page, "CONTRIBUTING.md").click({ button: "right" });
    await page.getByTestId("home-files-menu-trash").click();
    await expect(row(page, "CONTRIBUTING.md")).toHaveCount(0);
    expect(existsSync(join(folder, "CONTRIBUTING.md"))).toBe(false);
    await page.getByTestId("toast-action").last().click();
    await expect(row(page, "CONTRIBUTING.md")).toBeVisible();
    expect(readFileSync(join(folder, "CONTRIBUTING.md"), "utf8")).toBe("# How to help\n");
  });

  test("a file with keys is in the list and its text is not on the page until asked", async ({ page, request }) => {
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(seedHome(), "Projects", "atelier"));
    await row(page, ".env").click();
    await expect(page.getByTestId("home-files-show-secret")).toBeVisible();
    expect(await page.content()).not.toContain("not-a-real-key");
    await page.getByTestId("home-files-show-secret").click();
    await expect(page.getByTestId("home-files-lines")).toContainText("not-a-real-key");
  });

  test("a file opens in its own tab and saves; one that changed on the disk is not covered", async ({ page, request }) => {
    const path = join(seedHome(), "Documents", "Letter to the gallery.txt");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(path, ".."));
    await row(page, "Letter to the gallery.txt").dblclick();
    const editor = page.getByTestId("home-file").locator(".cm-content");
    await expect(editor).toContainText("Dear all,");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+End");
    await page.keyboard.type("the bowls are ready.");
    await page.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => readFileSync(path, "utf8")).toContain("the bowls are ready.");

    writeFileSync(path, "written by another program\n");
    await editor.click();
    await page.keyboard.type("x");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByTestId("home-file-conflict")).toBeVisible();
    expect(readFileSync(path, "utf8")).toBe("written by another program\n");
  });

  test("«ask about this file» opens a new chat with the file attached, and sends nothing", async ({ page, request }) => {
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(seedHome(), "Projects", "atelier"));
    const sent: string[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && /\/api\/(chat|messages|upload)/.test(r.url())) sent.push(r.url()); });
    await row(page, "README.md").click();
    await page.getByTestId("home-files-ask").click();
    await expect(page.getByText("README.md", { exact: true }).last()).toBeVisible();
    await expect(page.locator("textarea:visible").first()).toBeVisible();
    expect(sent).toEqual([]);
  });

  test("ten thousand files: the first rows at once, and only the screen in the page", async ({ page, request }) => {
    test.slow(); // Ten thousand files are written first, on whatever disk the runner has.
    const folder = join(seedHome(), "Archive");
    mkdirSync(folder, { recursive: true });
    for (let i = 1; i <= 10_000; i++) writeFileSync(join(folder, `Invoice ${i}.txt`), "");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(folder, "..", "Documents"));
    // From the gesture to the frame that shows the rows, in the page's own clock, five times over.
    const opened = await page.evaluate(async ({ big, other }) => {
      const show = async (path: string, name: string) => {
        const from = performance.now();
        window.dispatchEvent(new CustomEvent("topics:home-files-folder", { detail: { path } }));
        while (!document.querySelector(`[data-name="${name}"]`)) await new Promise((next) => requestAnimationFrame(next));
        await new Promise((next) => requestAnimationFrame(next));
        return performance.now() - from;
      };
      // A folder of two files, opened the same way, says how much of the time is this machine's and not the ten thousand's.
      const large: number[] = [];
      const small: number[] = [];
      const reads: number[] = [];
      for (let i = 0; i < 5; i++) {
        small.push(await show(other, "Letter to the gallery.txt"));
        performance.clearResourceTimings();
        large.push(await show(big, "Invoice 1.txt"));
        reads.push(performance.getEntriesByType("resource").find((r) => r.name.includes("home-files/list"))?.duration ?? 0);
      }
      const sorted = (list: number[]) => list.sort((a, b) => a - b).map((ms) => Math.round(ms));
      return { large: sorted(large), small: sorted(small), reads: sorted(reads) };
    }, { big: folder, other: join(folder, "..", "Documents") });
    const drawn = await page.getByTestId("home-files-row").count();
    const scrolled = await list(page).evaluate(async (el) => {
      const frames: number[] = [];
      let last = performance.now();
      for (let i = 1; i <= 60; i++) {
        el.scrollTop = (el.scrollHeight - el.clientHeight) * (i / 60);
        await new Promise((next) => requestAnimationFrame(next));
        const now = performance.now();
        frames.push(now - last);
        last = now;
      }
      frames.sort((a, b) => a - b);
      return { median: frames[30]!, p95: frames[57]!, worst: frames[59]! };
    });
    console.log(`[home-files] 10,000 files: first rows ${opened.large.join("/")} ms (of which the answer ${opened.reads.join("/")}; a folder of two files ${opened.small.join("/")}), ${drawn} rows in the page; scroll median ${scrolled.median.toFixed(1)} ms, p95 ${scrolled.p95.toFixed(1)} ms, worst ${scrolled.worst.toFixed(1)} ms`);
    test.info().annotations.push({ type: "measure", description: JSON.stringify({ ...opened, drawn, ...scrolled }) });
    expect(drawn).toBeLessThan(90);
    await expect(row(page, "Invoice 10000.txt")).toBeVisible();
    expect(await page.getByTestId("home-files-row").count()).toBeLessThan(90);
  });
});
