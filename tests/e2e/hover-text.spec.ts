/**
 * What appears under a resting pointer: a hint only when it says something, and
 * a cut line that slides to its end.
 *
 * The rules live on the document (`TooltipDelegate`), so most of them are read
 * on a small panel added to the running app with the app's own classes: the
 * same element, cut or whole, disabled or not, without hunting for a screen
 * that shows each case. The sidebar row and the composer are the real ones.
 */
import { test, expect, type Page } from "@playwright/test";
import { goToApp } from "./helpers";
import { hermetic } from "./fixtures/hermetic";
import { createTopic, resetPaneStore, cleanupAll } from "./helpers/api-fixtures";
import { expectNoCoveringTooltip, expectReadableWhenTruncated, tooltipText } from "./helpers/tooltip";

hermetic(test);

const LONG = "Revisione della migrazione dei pagamenti ricorrenti prima del rilascio di gennaio";

const tip = (page: Page) => page.getByRole("tooltip");
const at = (page: Page, id: string) => page.locator(`#probe-${id}`);

/** The panel sits in the middle, with room around it; its clicks are counted on `data-clicks`. */
async function panel(page: Page): Promise<void> {
  await goToApp(page);
  await page.evaluate((long) => {
    const host = document.createElement("div");
    host.id = "probe";
    host.className = "fixed z-[60] rounded-lg border border-app-border bg-elevated p-3 text-compact text-app-text";
    host.style.cssText = "left:360px;top:200px;width:420px";
    const icon = '<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" fill="currentColor"/></svg>';
    host.innerHTML = `
      <div class="flex gap-1.5" role="toolbar">
        <button id="probe-same" title="Salva">Salva</button>
        <button id="probe-icon" class="p-1" title="Aggiorna la pagina">${icon}</button>
        <button id="probe-next" class="p-1" title="Chiudi la scheda">${icon}</button>
        <button id="probe-off" class="p-1" disabled title="Prima scrivi un messaggio">${icon}</button>
        <button id="probe-menu" class="p-1" aria-haspopup="menu" aria-expanded="false" title="Altre azioni">${icon}</button>
      </div>
      <button id="probe-row" class="mt-3 flex w-full items-center gap-2 text-left" title="${long}">
        <span id="probe-glyph" class="shrink-0">${icon}</span>
        <span id="probe-line" class="min-w-0 truncate" style="width:180px">${long}</span>
        <span id="probe-chip" class="shrink-0 rounded-xs bg-app-hover px-1">3</span>
        <span id="probe-room" class="flex-1 self-stretch"></span>
      </button>
      <button id="probe-more" class="mt-3 block w-full text-left" title="${long}&#10;/Users/anna/progetti/pagamenti">
        <span id="probe-more-line" class="block truncate" style="width:300px">${long}</span>
      </button>
      <p id="probe-clamp" class="mt-3 line-clamp-2" style="width:150px">${long}</p>
      <div id="probe-scroller" class="mt-3 overflow-auto" style="height:40px"><button id="probe-inside" class="p-1" title="Dentro la lista">${icon}</button><div style="height:400px"></div></div>`;
    host.addEventListener("click", (e) => {
      const row = (e.target as Element).closest<HTMLElement>("button");
      if (row) row.dataset.clicks = String(Number(row.dataset.clicks ?? 0) + 1);
    });
    document.body.appendChild(host);
  }, LONG);
  await page.mouse.move(700, 600);
}

test.describe("hints that say something", () => {
  test.beforeEach(({}, info) => { info.annotations.push({ type: "spec", description: "TOOLTIP-02" }); });

  test("no hint for words already on screen, one for a mute icon", async ({ page }) => {
    await panel(page);
    await at(page, "same").hover();
    // The next hint opening proves the wait of this one is over.
    const quiet = await page.evaluate(() => new Promise<number>((done) => {
      let seen = 0;
      const started = performance.now();
      const look = () => {
        seen += document.querySelectorAll('[role="tooltip"]').length;
        if (performance.now() - started > 1200) done(seen); else requestAnimationFrame(look);
      };
      look();
    }));
    expect(quiet, "«Salva» on a button that reads «Salva»").toBe(0);
    await at(page, "icon").hover();
    await expect(tip(page)).toHaveText("Aggiorna la pagina");
  });

  test("the first hint waits, its neighbour does not", async ({ page }) => {
    await panel(page);
    await page.evaluate(() => {
      const w = window as unknown as { waits: Record<string, number> };
      w.waits = {};
      const over: Record<string, number> = {};
      document.addEventListener("mouseover", (e) => {
        const id = (e.target as Element).closest("button")?.id;
        if (id) over[id] ??= performance.now();
      }, true);
      new MutationObserver(() => {
        const text = document.querySelector('[role="tooltip"]')?.textContent;
        const id = text === "Aggiorna la pagina" ? "probe-icon" : text === "Chiudi la scheda" ? "probe-next" : null;
        if (id && over[id]) w.waits[id] ??= performance.now() - over[id];
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await at(page, "icon").hover();
    await expect(tip(page)).toHaveText("Aggiorna la pagina");
    await at(page, "next").hover();
    await expect(tip(page)).toHaveText("Chiudi la scheda");
    const waits = await page.evaluate(() => (window as unknown as { waits: Record<string, number> }).waits);
    expect(waits["probe-icon"]).toBeGreaterThanOrEqual(590);
    expect(waits["probe-next"]).toBeLessThan(300);
  });

  test("a press, a key, a scroll or a menu sends it away until the pointer leaves", async ({ page }) => {
    await panel(page);
    const gone = async (id: string) => {
      await expect(tip(page)).toHaveCount(0);
      // Moving on the same element does not bring it back, nor wake the native one.
      const box = (await at(page, id).boundingBox())!;
      await page.mouse.move(box.x + 6, box.y + 6);
      await expect.poll(() => at(page, id).getAttribute("title"), { message: "the native tooltip is off" }).toBeNull();
      await expect(tip(page)).toHaveCount(0);
      await page.mouse.move(700, 600);
      await expect(at(page, id), "the title is back for screen readers").toHaveAttribute("title", /./);
    };
    await at(page, "icon").hover();
    await expect(tip(page)).toBeVisible();
    await page.mouse.down();
    await page.mouse.up();
    await gone("icon");

    await at(page, "icon").hover();
    await expect(tip(page)).toBeVisible();
    await page.keyboard.press("a");
    await gone("icon");

    await at(page, "inside").hover();
    await expect(tip(page)).toBeVisible();
    await at(page, "scroller").evaluate((el) => { el.scrollTop = 4; });
    await gone("inside");

    await at(page, "menu").hover();
    await expect(tip(page)).toBeVisible();
    await at(page, "menu").evaluate((el) => el.setAttribute("aria-expanded", "true"));
    await gone("menu");
  });

  test("what a press opens under a still pointer says nothing until one goes to it", async ({ page }) => {
    await panel(page);
    const box = (await at(page, "icon").boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    // The press puts another control where the pointer is, as a composer that opens under it does.
    await at(page, "icon").evaluate((el) => el.addEventListener("click", () => {
      const cover = document.createElement("button");
      cover.id = "probe-cover";
      cover.title = "Priorità automatica";
      cover.style.cssText = `position:fixed;z-index:70;left:${el.getBoundingClientRect().left - 20}px;top:${el.getBoundingClientRect().top - 20}px;width:80px;height:80px`;
      document.body.appendChild(cover);
    }));
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect(at(page, "cover")).toBeVisible();
    // Longer than the first hint waits: this one must not come at all.
    const seen = await page.evaluate(() => new Promise<boolean>((done) => {
      const until = performance.now() + 1500;
      const look = () => { if (document.querySelector('[role="tooltip"]')) done(true); else if (performance.now() > until) done(false); else requestAnimationFrame(look); };
      look();
    }));
    expect(seen, "nobody went to it").toBe(false);
    await page.mouse.move(700, 600);
    await at(page, "cover").hover();
    await expect(tip(page)).toHaveText("Priorità automatica");
  });

  test("the keyboard gets it with the focus, and names stay for screen readers", async ({ page }) => {
    await panel(page);
    await at(page, "same").focus();
    await page.keyboard.press("Tab");
    await expect(at(page, "icon")).toBeFocused();
    await expect(tip(page)).toHaveText("Aggiorna la pagina");
    await expect(at(page, "icon")).toHaveAttribute("title", "Aggiorna la pagina");
    await at(page, "next").hover();
    await expect(tip(page)).toHaveText("Chiudi la scheda");
    // Its `title` is on hold, and the button still has its name.
    await expect(at(page, "next")).toHaveAccessibleName("Chiudi la scheda");
  });

  test("a hint covers neither its element nor what is beside it", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "TOOLTIP-03" });
    await panel(page);
    for (const id of ["icon", "next", "off", "inside"]) {
      await at(page, id).hover({ force: true });
      await expect(tip(page)).toHaveText((await at(page, id).getAttribute("data-tip"))!);
      await expectNoCoveringTooltip(at(page, id));
      await page.mouse.move(700, 600);
      await expect(tip(page)).toHaveCount(0);
    }
  });
});

for (const width of [1440, 768]) {
  test.describe(`a hint stands beside its icon, ${width} wide`, () => {
    test.use({ viewport: { width, height: 900 } });
    test.beforeEach(({}, info) => { info.annotations.push({ type: "spec", description: "TOOLTIP-03" }); });

    test("each icon at the head of the sidebar", async ({ page, request }) => {
      const topic = await createTopic(request, LONG);
      await resetPaneStore(request, [topic.id]);
      await goToApp(page);
      await expect(page.getByRole("treeitem", { name: LONG })).toBeVisible({ timeout: 15_000 });
      // Marked once: the set must not change while the pointer walks along it.
      const count = await page.evaluate(() => {
        const head = [...document.querySelectorAll("button[title], button[data-tip]")].filter((b) => {
          const box = b.getBoundingClientRect();
          return box.width > 0 && box.right <= 260 && box.top < 40;
        });
        head.forEach((b, i) => b.setAttribute("data-probe-head", String(i)));
        return head.length;
      });
      expect(count, "icons at the head of the column").toBeGreaterThanOrEqual(4);
      for (let i = 0; i < count; i++) {
        const icon = page.locator(`[data-probe-head="${i}"]`);
        await icon.hover();
        await expect(tip(page)).toHaveText(await tooltipText(icon));
        await expectNoCoveringTooltip(icon, { spares: "line" });
      }
      await cleanupAll(request, { topics: [topic.id] });
    });

    test("an icon at each edge of the window", async ({ page }) => {
      await goToApp(page);
      await page.evaluate(() => {
        const edges: Record<string, string> = {
          "top-left": "left:0;top:0", top: "left:50%;top:0", "top-right": "right:0;top:0",
          left: "left:0;top:50%", right: "right:0;top:50%",
          "bottom-left": "left:0;bottom:0", bottom: "left:50%;bottom:0", "bottom-right": "right:0;bottom:0",
        };
        for (const [edge, css] of Object.entries(edges)) {
          const b = document.createElement("button");
          b.id = `edge-${edge}`;
          b.title = `Apri il riepilogo della settimana, ${edge}`;
          b.style.cssText = `position:fixed;z-index:60;width:24px;height:24px;background:#888;${css}`;
          document.body.appendChild(b);
        }
      });
      for (const edge of ["top-left", "top", "top-right", "right", "bottom-right", "bottom", "bottom-left", "left"]) {
        const icon = page.locator(`#edge-${edge}`);
        await icon.hover();
        await expect(tip(page)).toHaveText(new RegExp(`, ${edge}$`));
        await expectNoCoveringTooltip(icon, { spares: "none" });
      }
    });
  });
}

test.describe("cut text", () => {
  test.beforeEach(async ({ page }, info) => {
    info.annotations.push({ type: "spec", description: "TEXTSCROLL-01" });
    // The suite runs with reduced motion, where nothing slides.
    await page.emulateMedia({ reducedMotion: "no-preference" });
  });

  test("resting anywhere on the row slides its line; icon, chip and click stay as they are", async ({ page }) => {
    await panel(page);
    const still = () => page.evaluate(() => ["glyph", "chip", "row"].map((id) => {
      const b = document.getElementById(`probe-${id}`)!.getBoundingClientRect();
      return [b.x, b.y, b.width, b.height];
    }));
    const before = await still();
    await expectReadableWhenTruncated(at(page, "line"), { over: at(page, "room") });
    expect(await still()).toEqual(before);
    // The name has been read to its end: the hint that repeats it stays away.
    await expect(tip(page)).toHaveCount(0);
    await page.mouse.down();
    await page.mouse.up();
    await expect(at(page, "row")).toHaveAttribute("data-clicks", "1");
    // Pressing sends it home, with its dots.
    await expect.poll(() => at(page, "line").evaluate((el) => el.scrollLeft)).toBe(0);
    await expect(at(page, "line")).not.toHaveAttribute("data-text-scroll", /./);
    expect(await at(page, "line").evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
  });

  test("it slides at a steady pace, fades instead of dots, and comes back in steps", async ({ page }) => {
    await panel(page);
    const track = page.evaluate(() => new Promise<{ t: number; x: number; dots: string; mask: string }[]>((done) => {
      const line = document.getElementById("probe-line")!;
      const seen: { t: number; x: number; dots: string; mask: string }[] = [];
      const started = performance.now();
      let home = 0;
      const look = () => {
        const s = getComputedStyle(line);
        seen.push({ t: performance.now(), x: line.scrollLeft, dots: s.textOverflow, mask: s.maskImage });
        const max = line.scrollWidth - line.clientWidth;
        if (line.scrollLeft >= max - 1) document.getElementById("probe")!.dataset.end = "1";
        if (document.getElementById("probe")!.dataset.end && line.scrollLeft === 0 && ++home > 3) done(seen);
        else if (performance.now() - started > 25_000) done(seen);
        else requestAnimationFrame(look);
      };
      look();
    }));
    await at(page, "line").hover();
    await expect(page.locator("#probe")).toHaveAttribute("data-end", "1", { timeout: 20_000 });
    await page.mouse.move(700, 600);
    const seen = await track;
    const top = Math.max(...seen.map((s) => s.x));
    const first = seen.findIndex((s) => s.x > 0);
    const last = seen.findIndex((s) => s.x >= top);
    const pace = (top - seen[first]!.x) / ((seen[last]!.t - seen[first]!.t) / 1000);
    expect(pace, "pixels per second").toBeGreaterThan(32);
    expect(pace, "pixels per second").toBeLessThan(48);
    const midway = seen[Math.floor((first + last) / 2)]!;
    expect(midway.dots).toBe("clip");
    expect(midway.mask).toContain("linear-gradient");
    const wayBack = seen.slice(last).filter((s) => s.x > 0 && s.x < top - 1);
    expect(wayBack.length, "frames on the way back").toBeGreaterThan(1);
  });

  test("a hint with more than the name comes after the slide, not during it", async ({ page }) => {
    await panel(page);
    await expectReadableWhenTruncated(at(page, "more-line"));
    await expect(tip(page)).toContainText("/Users/anna/progetti/pagamenti");
    await expectNoCoveringTooltip(at(page, "more"));
  });

  test("two clamped lines get a hint, and nothing slides", async ({ page }) => {
    await panel(page);
    await expectReadableWhenTruncated(at(page, "clamp"), { moves: false });
  });

  test("with reduced motion the hint carries the whole text", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await panel(page);
    await expectReadableWhenTruncated(at(page, "line"), { over: at(page, "row"), moves: false });
  });

  test("a long chat name in the sidebar slides from any point of its row", async ({ page, request }) => {
    const topic = await createTopic(request, LONG);
    await resetPaneStore(request, [topic.id]);
    await goToApp(page);
    const row = page.getByRole("treeitem", { name: LONG });
    const name = row.locator('[data-row-name="chat"]');
    await expect(name).toBeVisible({ timeout: 15_000 });
    const box = (await row.boundingBox())!;
    // The very edge of the row, off the letters.
    await page.mouse.move(box.x + 3, box.y + box.height / 2);
    await expect.poll(() => name.evaluate((el) => el.scrollLeft), { message: "the name never moved" }).toBeGreaterThan(0);
    // Onto the letters: the same slide goes on, it does not start again.
    const before = await name.evaluate((el) => el.scrollLeft);
    await page.mouse.move(box.x + 40, box.y + box.height / 2);
    await expectReadableWhenTruncated(name);
    expect(await name.evaluate((el) => el.scrollLeft)).toBeGreaterThan(before);
    await expect(tip(page)).toHaveCount(0);
    await page.mouse.move(900, 500);
    await expect.poll(() => name.evaluate((el) => el.scrollLeft)).toBe(0);
    await cleanupAll(request, { topics: [topic.id] });
  });
});
