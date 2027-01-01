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
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { appOnThisComputer, clearHome, forgetKey, openPage, seedHome, seedInterruptedSave } from "./helpers/home-files";
import { E2E_BASE } from "./helpers/test-server";

hermetic(test);

const row = (page: Page, name: string) => page.locator(`[data-testid="home-files-row"][data-name="${name}"]`);
const list = (page: Page) => page.getByTestId("home-files-list");

async function start(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator('[aria-label="Topics sidebar"]:visible, [data-testid="mobile-chrome-bar"]:visible, [data-testid="sidebar-reopen"]:visible').first()).toBeVisible({ timeout: 15_000 });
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
test.afterEach(() => { forgetKey(); });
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
    // macOS corrects what looks like a misspelt word: in a file's name that is a wrong name.
    for (const field of ["home-files-rename", "home-files-search"]) {
      await expect(page.getByTestId(field)).toHaveAttribute("autocorrect", "off");
      await expect(page.getByTestId(field)).toHaveAttribute("spellcheck", "false");
    }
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

  test("a key saved under an innocent name is not shown either, beside the list and in a tab", async ({ page, request }) => {
    const folder = join(seedHome(), "Documents");
    writeFileSync(join(folder, "shopping.txt"), "bread, milk\nSHOP_PASSWORD=not-in-sight-9\n");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, folder);
    await row(page, "shopping.txt").click();
    await expect(page.getByTestId("home-files-show-secret")).toBeVisible();
    await expect(page.getByTestId("home-files-ask")).toHaveCount(0);
    await row(page, "shopping.txt").dblclick();
    await expect(page.getByTestId("home-file")).toBeVisible();
    await expect(page.getByTestId("home-file-show-secret")).toBeVisible();
    expect(await page.content()).not.toContain("not-in-sight-9");
    await page.getByTestId("home-file-show-secret").click();
    await expect(page.locator(".cm-content:visible").first()).toContainText("not-in-sight-9");
  });

  test("a folder Topics keeps for itself does not open, by its name or through a link, and its file is not shown", async ({ page, request }) => {
    const projects = join(seedHome(), "Projects");
    const kept = join(projects, ".topics-secrets");
    mkdirSync(kept);
    writeFileSync(join(kept, "kept-inside.txt"), "not-in-sight-7\n");
    symlinkSync(kept, join(projects, "holidays"), "dir");
    symlinkSync(join(kept, "kept-inside.txt"), join(projects, "letter.txt"));
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, projects);
    for (const name of [".topics-secrets", "holidays"]) {
      const answer = page.waitForResponse((res) => res.url().includes("/api/home-files/list") && res.status() === 403);
      await row(page, name).dblclick();
      expect(await (await answer).text()).toContain("topics_secret");
      await expect(page.getByTestId("home-files").getByText(/credenziali di Topics|Topics' own credentials/).first()).toBeVisible();
      await expect(row(page, "kept-inside.txt")).toHaveCount(0);
      expect(await page.content()).not.toContain("kept-inside");
      await page.reload();
      await openPage(page);
      const agree = page.getByTestId("home-files-agree");
      await expect(agree.or(list(page)).first()).toBeVisible({ timeout: 15_000 });
      if (await agree.isVisible()) await agree.click();
      await expect(row(page, "letter.txt")).toBeVisible({ timeout: 15_000 });
    }
    await row(page, "letter.txt").click();
    await page.getByTestId("home-files-show-secret").click();
    await row(page, "letter.txt").dblclick();
    await expect(page.getByTestId("home-file")).toBeVisible();
    expect(await page.content()).not.toContain("not-in-sight-7");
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
    const notice = page.getByTestId("home-file").getByTestId("unsaved-notice");
    await expect(notice).toHaveAttribute("data-kind", "conflict");
    expect(readFileSync(path, "utf8")).toBe("written by another program\n");
    // The person saw it and chooses their own text: only now it goes over.
    await notice.getByRole("button", { name: /save my text|salva il mio testo/i }).click();
    await expect.poll(() => readFileSync(path, "utf8")).toContain("the bowls are ready.");
    await expect(notice).toHaveCount(0);
  });

  test("text typed and not saved is there after a reload, and leaves only when the person throws it away (WINDOW-08)", async ({ page, request }) => {
    const path = join(seedHome(), "Documents", "Letter to the gallery.txt");
    const before = readFileSync(path, "utf8");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(path, ".."));
    await row(page, "Letter to the gallery.txt").dblclick();
    const file = page.getByTestId("home-file").filter({ visible: true });
    await file.locator(".cm-content").click();
    await page.keyboard.type("Half a thought. ");
    await expect(page.getByTestId("home-file-unsaved")).toBeVisible();
    await page.reload();
    await expect(file.locator(".cm-content")).toContainText("Half a thought.", { timeout: 15_000 });
    await expect(file.getByTestId("unsaved-notice")).toHaveAttribute("data-kind", "restored");
    expect(readFileSync(path, "utf8")).toBe(before);
    await file.getByTestId("unsaved-notice").getByRole("button", { name: /^(discard|scarta)$/i }).click();
    await expect(file.locator(".cm-content")).not.toContainText("Half a thought.");
    await expect(page.getByTestId("home-file-unsaved")).toHaveCount(0);
  });

  for (const name of [".env", "innocent.txt"]) {
    test(`keys typed in ${name} are never on the device, and a reload asks first (WINDOW-08)`, async ({ page, request }) => {
      const path = join(seedHome(), "Projects/atelier", name);
      const before = name === ".env" ? readFileSync(path, "utf8") : ["BEGIN", "END"].map((edge) => `-----${edge} PRIVATE KEY-----`).join(`\n${"MIIEvQ".repeat(12)}\n`) + "\n";
      writeFileSync(path, before);
      await appOnThisComputer(page, request, E2E_BASE);
      await openOn(page, join(path, ".."));
      await row(page, name).dblclick();
      const file = page.getByTestId("home-file").filter({ visible: true });
      await file.getByTestId("home-file-show-secret").click();
      await file.locator(".cm-content").click();
      await page.keyboard.type("NEW_KEY=typed-here ");
      await expect(file.getByTestId("unsaved-notice")).toHaveAttribute("data-kind", "secret");
      const kept = () => page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
      expect(await kept()).not.toMatch(/typed-here|not-a-real-key|PRIVATE KEY/);
      await page.screenshot({ path: `test-results/visual-proof/secret-${name.replace(".", "")}.png` });
      const asked: string[] = [];
      page.on("dialog", (d) => { asked.push(d.type()); void d.accept(); });
      await page.reload();
      expect(asked).toEqual(["beforeunload"]);
      await expect(file.getByTestId("home-file-show-secret")).toBeVisible({ timeout: 15_000 });
      expect(await kept()).not.toMatch(/typed-here|not-a-real-key|PRIVATE KEY/);
      expect(readFileSync(path, "utf8")).toBe(before);
    });
  }

  test("a save was interrupted and the file is not surely ours: one line leads to the two texts, and the file waits for the person", async ({ page, request }) => {
    const path = join(seedHome(), "Documents", "Letter to the gallery.txt");
    writeFileSync(path, "");
    seedInterruptedSave(path, "Dear all,\nthe bowls are drying.\n", "Dear all,\nthe bowls are ready.\n");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(path, ".."));
    await row(page, "Letter to the gallery.txt").dblclick();
    const notice = page.getByTestId("home-file-unfinished");
    await expect(notice).toBeVisible();
    await page.screenshot({ path: "test-results/visual-proof/home-files-unfinished-notice.png" });
    await notice.getByRole("button").click();
    const compare = page.getByTestId("home-file-compare");
    await expect(compare).toContainText("the bowls are ready.");
    // A change of width may draw the tab again, and then the comparison starts closed: the line is still there to open it.
    for (const [width, height] of [[375, 812], [768, 1024], [3440, 1440], [1440, 900]] as const) {
      await page.setViewportSize({ width, height });
      await expect(async () => {
        if (!(await compare.isVisible())) await notice.getByRole("button").click({ timeout: 1_000 });
        await expect(compare).toContainText("the bowls are ready.", { timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      await page.screenshot({ path: `test-results/visual-proof/home-files-unfinished-compare-${width}.png` });
    }
    await notice.getByRole("button", { name: /text before|testo di prima/i }).click();
    await expect(compare).toContainText("the bowls are drying.");
    await notice.getByRole("button", { name: /you were saving|stavi salvando/i }).click();
    expect(readFileSync(path, "utf8")).toBe("");

    // Typed and not saved: the left side stays the file on the disk, the line says so, and nothing covers it without a yes.
    const editor = page.getByTestId("home-file").locator(".cm-content");
    await notice.getByRole("button", { name: /back to the file|torna al file/i }).click();
    await editor.click();
    await page.keyboard.type("a line of mine");
    await expect(notice).toContainText(/unsaved changes|modifiche non salvate/i);
    await notice.getByRole("button").click();
    await expect(compare).toContainText("the bowls are ready.");
    await expect(compare).not.toContainText("a line of mine");
    await page.screenshot({ path: "test-results/visual-proof/home-files-unfinished-unsaved.png" });
    const use = notice.getByRole("button", { name: /use text|usa testo/i });
    const question = page.getByRole("dialog").or(page.getByRole("alertdialog")).filter({ hasText: /unsaved changes|modifiche non salvate/i });
    await use.click();
    await expect(question).toBeVisible();
    await page.screenshot({ path: "test-results/visual-proof/home-files-unfinished-cover.png" });
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    await notice.getByRole("button", { name: /back to the file|torna al file/i }).click();
    await expect(editor).toContainText("a line of mine");
    await notice.getByRole("button").click();
    await use.click();
    await question.getByRole("button", { name: /use text|usa testo/i }).click();
    await expect(editor).toContainText("the bowls are ready.");
    expect(readFileSync(path, "utf8")).toBe("");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+s");
    await expect.poll(() => readFileSync(path, "utf8")).toBe("Dear all,\nthe bowls are ready.\n");
    await expect(notice).toHaveCount(0);
  });

  test("letters typed faster than the page draws are all there (WINDOW-08)", async ({ page, request }) => {
    const path = join(seedHome(), "Documents", "Letter to the gallery.txt");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(path, ".."));
    await row(page, "Letter to the gallery.txt").dblclick();
    const editor = page.getByTestId("home-file").filter({ visible: true }).locator(".cm-content");
    await editor.click();
    await page.keyboard.press("ControlOrMeta+a");
    // One letter per task, with no frame in between: the text the parent hands back is always a late one.
    const typed = Array.from({ length: 400 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    await page.evaluate(async (text) => {
      const turn = new MessageChannel();
      for (const letter of text) {
        document.execCommand("insertText", false, letter);
        await new Promise<void>((done) => { turn.port1.onmessage = () => done(); turn.port2.postMessage(0); });
      }
    }, typed);
    await expect(editor).toHaveText(typed);
  });

  test("the disk is full: it is said, and what was typed is still in the editor to save again", async ({ page, request }) => {
    const path = join(seedHome(), "Documents", "Letter to the gallery.txt");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(path, ".."));
    await row(page, "Letter to the gallery.txt").dblclick();
    const editor = page.locator(".cm-content:visible").first();
    await editor.click();
    await page.keyboard.type("Typed before the disk was full. ");
    await page.route("**/api/home-files/content", (route) => (route.request().method() === "PUT"
      ? route.fulfill({ status: 507, json: { error: "no_space", code: "no_space" } }) : route.continue()));
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByText(/disk is full|disco è pieno/i).first()).toBeVisible();
    await expect(page.getByTestId("home-file-unsaved")).toBeVisible();
    await expect(editor).toContainText("Typed before the disk was full.");
    await page.unroute("**/api/home-files/content");
    await page.keyboard.press("ControlOrMeta+s");
    await expect(page.getByTestId("home-file-unsaved")).toHaveCount(0);
    expect(readFileSync(path, "utf8")).toContain("Typed before the disk was full.");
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

  test("a file dragged onto a folder moves there, and the undo brings it back", async ({ page, request }) => {
    const folder = join(seedHome(), "Projects", "atelier");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, folder);
    await row(page, "CONTRIBUTING.md").dragTo(row(page, "client"));
    await expect(row(page, "CONTRIBUTING.md")).toHaveCount(0);
    expect(readFileSync(join(folder, "client", "CONTRIBUTING.md"), "utf8")).toBe("# How to help\n");
    await page.getByTestId("toast-action").last().click();
    await expect(row(page, "CONTRIBUTING.md")).toBeVisible();
    expect(existsSync(join(folder, "client", "CONTRIBUTING.md"))).toBe(false);
  });

  test("a folder seen before comes back at once, and what changed outside joins it", async ({ page, request }) => {
    const projects = join(seedHome(), "Projects");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, projects);
    await row(page, "atelier").dblclick();
    await expect(row(page, "README.md")).toBeVisible();
    let answer = () => {};
    const held = new Promise<void>((done) => { answer = done; });
    await page.route("**/api/home-files/list**", async (route) => { await held; await route.continue(); });
    writeFileSync(join(projects, "from-outside.txt"), "");
    await list(page).focus();
    await page.keyboard.press(await page.evaluate(() => /mac/i.test(navigator.platform)) ? "Meta+ArrowUp" : "Alt+ArrowUp");
    // The disk has not answered yet: this is the folder as it was.
    await expect(row(page, "atelier")).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "from-outside.txt")).toHaveCount(0);
    answer();
    await expect(row(page, "from-outside.txt")).toBeVisible();
    await expect(row(page, "atelier")).toHaveAttribute("aria-selected", "true");
  });

  test("a folder pinned among the places stays there after a reload, until it is taken out", async ({ page, request }) => {
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(seedHome(), "Projects"));
    const place = page.getByTestId("place-row").filter({ hasText: "atelier" });
    await expect(place).toHaveCount(0);
    await row(page, "atelier").click({ button: "right" });
    await page.getByTestId("home-files-menu-pin").click();
    await expect(place).toBeVisible();
    await page.reload();
    await place.click();
    await expect(row(page, "README.md")).toBeVisible();
    await expect(place).toHaveAttribute("aria-current", "page");
    await place.click({ button: "right" });
    await page.getByTestId("home-files-menu-pin").click();
    await expect(place).toHaveCount(0);
  });

  test("ten thousand files: the first rows at once, and only the screen in the page", async ({ page, request }) => {
    test.slow(); // Ten thousand files are written first, on whatever disk the runner has.
    const folder = join(seedHome(), "Archive");
    mkdirSync(folder, { recursive: true });
    for (let i = 1; i <= 10_000; i++) writeFileSync(join(folder, `Invoice ${i}.txt`), "");
    await appOnThisComputer(page, request, E2E_BASE);
    await openOn(page, join(folder, "..", "Documents"));
    // From the gesture to the frame that shows the rows, in the page's own clock: never seen, then seen before.
    const opened = await page.evaluate(async ({ big, other }) => {
      const show = async (path: string, name: string) => {
        const from = performance.now();
        window.dispatchEvent(new CustomEvent("topics:home-files-folder", { detail: { path } }));
        while (!document.querySelector(`[data-name="${name}"]`)) await new Promise((next) => requestAnimationFrame(next));
        await new Promise((next) => requestAnimationFrame(next));
        return Math.round(performance.now() - from);
      };
      const first = await show(big, "Invoice 1.txt");
      await show(other, "Letter to the gallery.txt");
      return { first, again: await show(big, "Invoice 1.txt") };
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
    console.log(`[home-files] 10,000 files: first rows ${opened.first} ms, seen before ${opened.again} ms, ${drawn} rows in the page; scroll median ${scrolled.median.toFixed(1)} ms, p95 ${scrolled.p95.toFixed(1)} ms, worst ${scrolled.worst.toFixed(1)} ms`);
    test.info().annotations.push({ type: "measure", description: JSON.stringify({ ...opened, drawn, ...scrolled }) });
    expect(drawn).toBeLessThan(90);
    await expect(row(page, "Invoice 10000.txt")).toBeVisible();
    expect(await page.getByTestId("home-files-row").count()).toBeLessThan(90);
  });
});
