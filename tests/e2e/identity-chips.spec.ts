/**
 * THE FOOT OF THE COLUMN, MEASURED: chips that scroll, one card that fits.
 *
 * The band used to be three mini-cards on one line (me, my groups, my
 * friends), each a door to a panel of its own. It is now two things and no
 * more (STATUSLINE-04): a row of CHIPS, one per friend who is here right now,
 * that scrolls sideways and is not drawn at all when nobody is around; and ONE
 * CARD that is you, as wide as the column, carrying your face, your first
 * name and what the machine is spending. Everything else is behind the card.
 *
 * Each of those decisions is a number this file reads off the screen rather
 * than a sentence in a docstring:
 *
 *  1. THE CARD FITS, AT EVERY WIDTH. The column can be 248, 256 or 400 wide
 *     (`useSidebarAndLayout` clamps the drag to `max(248, min(400, x))`, and
 *     `DEFAULT_SETTINGS.sidebarWidth` is 256). At each of them the band does
 *     not overflow its box and the card does not overflow its own: a name that
 *     does not fit truncates, it does not push the numbers off the edge. The
 *     width is seeded through the key the app persists it under and then
 *     VERIFIED on the sidebar box: a test that measures a 256px column three
 *     times measures nothing.
 *
 *  2. THE CHIPS SCROLL, THEY DO NOT WRAP. Five people at 248 do not fit on
 *     one line, and the answer is a row that scrolls, not a band that grows a
 *     second line: the ONLY box in the band allowed to hold more than it
 *     shows is the chip row. `flex-wrap` is read from the computed style and
 *     the chips are checked to share one top.
 *
 *  3. EVERY CHIP AND THE CARD ARE STILL TARGETS. `CHIP_TARGET_PX` is imported
 *     rather than spelled out here, so the floor and the assertion cannot
 *     drift apart.
 *
 *  4. THE INK STILL READS OVER THE VEIL. A filled chip is a background change
 *     under text whose tokens were tuned against the BARE chrome, so those
 *     tokens are re-measured against what the eye sees: `helpers/contrast.ts`
 *     composites the ancestors up to the first opaque background instead of
 *     trusting the declared colour of the node. axe-core runs on the same
 *     band, scoped, as the second opinion.
 *
 * BOTH THEMES, because they lose in opposite directions: the veil is black over
 * a light chrome (which darkens the ground under dark ink) and white over a
 * dark one (which lifts it). Switching costs one `emulateMedia` and a reload,
 * so there is no reason to pick one and argue about the other.
 *
 * @covers STATUSLINE-04, STATUSLINE-01
 */
import { openPhoneHomeTools } from "./helpers/phone-home-tools";
import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { hermetic } from "./fixtures/hermetic";
import { AA_TESTO, contrastOf } from "./helpers/contrast";
import { clipDiConsegna } from "./helpers/clip";
import { beat } from "./helpers/evidence";
import { E2E_BASE } from "./helpers/test-server";
import { CHIP_TARGET_PX } from "../../client/src/components/Sidebar/identityChip";
import {
  alone, crowd, friendsAway, openMenu, populated, setSidebarWidth, stubIdentity, throng, withMachineNumbers,
} from "./helpers/identity-stub";

hermetic(test);

/** Everything this file produces goes in one place, evidence included. */
const SHOTS = "test-results/identity-chips";
/** The two delivery shots the card asks for, by name, in their own folder. */
const REDESIGN_SHOTS = "test-results/sidebar-redesign";
/** `__dirname` and not `import.meta.url`: Playwright transpiles specs to CJS. */
const AXE_PATH = resolve(__dirname, "../../node_modules/axe-core/axe.min.js");
const BAND = '[data-testid="identity-block"]';

/**
 * The three widths the column can actually be at. Not round numbers picked for
 * a test: 248 and 400 are the two ends the resize drag clamps to, 256 is what a
 * fresh installation starts on.
 */
const WIDTHS = [248, 256, 400] as const;

interface Box { top: number; bottom: number; left: number; right: number; width: number; height: number }

interface BandGeometry {
  /** The band's own overflow budget. Equal means nothing is cropped sideways. */
  band: Box & { scrollWidth: number; clientWidth: number; innerWidth: number };
  /** The card: its box, and whether its CONTENT fits in it. */
  card: Box & { scrollWidth: number; clientWidth: number };
  /** The chip row, or `null` when nobody is here and the row is not drawn. */
  row: (Box & { scrollWidth: number; clientWidth: number; flexWrap: string }) | null;
  /**
   * Every button in the band, chips and card alike.
   *
   * `spill` is how far a button's own CONTENT is painted past its right edge.
   * It is a measurement of ink, not of boxes, and it is the one the pixels
   * agree with: a box can be innocent while the glyph, the name and the
   * numbers inside it are laid out at full size over the neighbour.
   */
  buttons: Array<{ id: string; label: string } & Box & { spill: number }>;
}

/** The band's geometry, read in one round trip so no two boxes are measured a
 *  frame apart from each other. */
async function bandGeometry(page: Page): Promise<BandGeometry> {
  return page.evaluate(() => {
    const band = document.querySelector<HTMLElement>('[data-testid="identity-block"]');
    if (!band) throw new Error("no identity band on screen");
    const box = (el: Element): Box => {
      const r = el.getBoundingClientRect();
      return {
        top: Math.round(r.top), bottom: Math.round(r.bottom),
        left: Math.round(r.left), right: Math.round(r.right),
        width: Math.round(r.width), height: Math.round(r.height),
      };
    };
    const card = band.querySelector<HTMLElement>('[data-testid="identity-me-profile"]');
    if (!card) throw new Error("no user card in the band");
    const row = band.querySelector<HTMLElement>('[data-testid="friend-chips"]');
    const bandStyle = getComputedStyle(band);
    return {
      band: {
        ...box(band),
        scrollWidth: band.scrollWidth,
        clientWidth: band.clientWidth,
        innerWidth: band.clientWidth - parseFloat(bandStyle.paddingLeft) - parseFloat(bandStyle.paddingRight),
      },
      card: { ...box(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth },
      row: row
        ? { ...box(row), scrollWidth: row.scrollWidth, clientWidth: row.clientWidth, flexWrap: getComputedStyle(row).flexWrap }
        : null,
      buttons: Array.from(band.querySelectorAll<HTMLElement>("button")).map((b) => {
        const r = b.getBoundingClientRect();
        let far = r.right;
        for (const child of Array.from(b.querySelectorAll<HTMLElement>("*"))) {
          const c = child.getBoundingClientRect();
          if (c.width <= 0) continue;
          // A CLIPPED CHILD DOES NOT PAINT. This measures ink, not layout: a
          // clipped box still reports its full geometric rect, so the raw
          // `right` would read a spill that nothing ever draws. Clamping to
          // every clipping ancestor up to the button is what makes the number
          // mean what the assertion says it means.
          let right = c.right;
          for (let a = child.parentElement; a; a = a.parentElement) {
            const cs = getComputedStyle(a);
            if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
              right = Math.min(right, a.getBoundingClientRect().right);
            }
            if (a === b) break;
          }
          if (right > far) far = right;
        }
        return {
          id: b.getAttribute("data-testid") ?? "(unnamed button)",
          label: b.getAttribute("aria-label") ?? "",
          ...box(b),
          spill: Math.round(far - r.right),
        };
      }),
    };
  });
}

/**
 * Tag every element in the band that paints TEXT of its own, and hand back a
 * selector for each.
 *
 * The attribute exists so `contrastOf` (which takes a selector) can point at a
 * node found by walking the DOM: the WCAG arithmetic and the compositing walk
 * stay in the shared helper instead of being copied here, which is how a
 * contrast gate quietly stops measuring what it believes it measures.
 */
async function probeInk(page: Page): Promise<Array<{ label: string; selector: string; text: string }>> {
  return page.evaluate(() => {
    const band = document.querySelector('[data-testid="identity-block"]');
    if (!band) throw new Error("no identity band on screen");
    for (const stale of Array.from(document.querySelectorAll("[data-ink-probe]"))) {
      stale.removeAttribute("data-ink-probe");
    }
    const out: Array<{ label: string; selector: string; text: string }> = [];
    let n = 0;
    for (const el of Array.from(band.querySelectorAll<HTMLElement>("*"))) {
      // Only the element that OWNS the text node paints it. Measuring a parent
      // would judge ink it does not draw, and would count one chip three times.
      const own = Array.from(el.childNodes)
        .filter((c) => c.nodeType === 3)
        .map((c) => c.textContent ?? "")
        .join("")
        .trim();
      if (!own) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const chip = el.closest("[data-testid]")?.getAttribute("data-testid") ?? "identity-block";
      el.setAttribute("data-ink-probe", String(n));
      out.push({ label: `${chip} "${own}"`, selector: `[data-ink-probe="${n}"]`, text: own });
      n++;
    }
    return out;
  });
}

interface AxeViolation {
  id: string;
  impact: string | null;
  help: string;
  nodes: Array<{ target: unknown; failureSummary?: string }>;
}

/** axe-core on the band only. Scoped, because the rest of the app has its own
 *  audits and a violation from the topic tree would be noise here. */
async function runAxe(page: Page): Promise<AxeViolation[]> {
  await page.addScriptTag({ path: AXE_PATH });
  return page.evaluate(async (sel) => {
    const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: AxeViolation[] }> } }).axe;
    const res = await axe.run(
      { include: [[sel]] },
      { resultTypes: ["violations"], rules: { "color-contrast": { enabled: true } } },
    );
    return res.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 5).map((n) => ({ target: n.target, failureSummary: n.failureSummary })),
    }));
  }, BAND) as Promise<AxeViolation[]>;
}

/** The numbers reach disk BEFORE they are judged: a red that only says
 *  "expected >= 4.5" costs a whole rerun to find out what it actually read. */
function persist(name: string, payload: unknown): void {
  mkdirSync(SHOTS, { recursive: true });
  writeFileSync(join(SHOTS, `${name}.json`), JSON.stringify(payload, null, 2));
}

/** Enough of the column to recognise it, with the band at the bottom of the
 *  frame. A crop of the band alone proves the measurement and is unreadable as
 *  a thumbnail, which is how this evidence gets looked at. */
async function shootColumn(page: Page, file: string): Promise<void> {
  const box = await page.getByTestId("identity-block").boundingBox();
  const width = 720;
  const height = 500;
  await page.screenshot({
    path: join(SHOTS, file),
    clip: {
      x: 0,
      y: Math.max(0, Math.round((box?.y ?? 700) + (box?.height ?? 24) + 10 - height)),
      width,
      height,
    },
  });
}

test.describe("the foot of the column", () => {
  test("CHIPS-01: the card fits and the chips scroll, at 248, 256 and 400", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // THREE POPULATIONS, because the failure modes are opposite: two and
    // three chips are the ordinary mornings and fit at every width, five is
    // the one that does not fit at 248 and has to SCROLL rather than wrap.
    // The machine's numbers are on for all, because the card with memory, CPU
    // and a dot is the widest the card ever gets, and that is the pressure the
    // narrowest column has to survive.
    await withMachineNumbers(page);
    const cases = [
      { name: "two-here", population: populated(), chips: 2 },
      { name: "three-here", population: crowd(), chips: 3 },
      { name: "five-here", population: throng(), chips: 5 },
    ];
    const measures: Array<{ case: string; asked: number; column: number; chips: number } & BandGeometry> = [];

    await stubIdentity(page, cases[0]!.population);
    await page.goto("/");
    for (const c of cases) {
      await stubIdentity(page, c.population);
      for (const width of WIDTHS) {
        const column = await setSidebarWidth(page, width);
        await expect(page.getByTestId("friend-chip")).toHaveCount(c.chips, { timeout: 20000 });
        await expect(page.getByTestId("identity-me-profile").getByTestId("metrics-total")).toContainText("%", { timeout: 20000 });
        measures.push({ case: c.name, asked: width, column, chips: c.chips, ...(await bandGeometry(page)) });
        await shootColumn(page, c.name === "two-here" ? `after-${width}.png` : `after-${width}-three-here.png`);
      }
    }
    persist("band-geometry", measures);

    for (const m of measures) {
      const where = `${m.case} at ${m.asked}px`;
      // THE COLUMN REALLY IS THAT WIDE. Without this the assertions below would
      // pass three times over the same 256px band and prove nothing.
      expect(m.column, `${where}: sidebar measured ${m.column}px`).toBe(m.asked);

      // THE BAND HOLDS NOTHING IT DOES NOT SHOW. The only box allowed to
      // scroll is the chip row, and its overflow is its own: the band's
      // budget has to balance regardless.
      expect(m.band.scrollWidth, `${where}: band overflows, ${m.band.scrollWidth} > ${m.band.clientWidth}`)
        .toBeLessThanOrEqual(m.band.clientWidth + 1);

      // THE CARD IS AS WIDE AS THE COLUMN, AND NO WIDER. A card narrower than
      // the column is a chip again; a card wider than it is cropped.
      expect(Math.abs(m.card.width - m.band.innerWidth), `${where}: card is ${m.card.width}px in a ${m.band.innerWidth}px band`)
        .toBeLessThanOrEqual(1);
      // AND ITS CONTENT FITS IN IT: the name truncates, the numbers stay.
      expect(m.card.scrollWidth, `${where}: card content ${m.card.scrollWidth} > box ${m.card.clientWidth}`)
        .toBeLessThanOrEqual(m.card.clientWidth + 1);

      // THE ROW IS THERE (somebody is here), ON ONE LINE, AND IT SCROLLS.
      expect(m.row, `${where}: no chip row with ${m.chips} friends here`).not.toBeNull();
      const row = m.row!;
      expect(row.flexWrap, `${where}: the chip row wraps`).toBe("nowrap");
      // Above the card, not beside it and not under it.
      expect(row.bottom, `${where}: row ends at ${row.bottom}, card starts at ${m.card.top}`)
        .toBeLessThanOrEqual(m.card.top);
      // One column step (6px) between them, as between any two rows: the card
      // must not drop when someone turns up (it was 7 on 25/11).
      expect(Math.abs(m.card.top - row.bottom - 6), `${where}: ${m.card.top - row.bottom}px from row to card`)
        .toBeLessThanOrEqual(1);
      const chips = m.buttons.filter((b) => b.id === "friend-chip");
      expect(chips, `${where}: ${chips.length} chips on the row`).toHaveLength(m.chips);
      const tops = chips.map((c) => c.top);
      expect(Math.max(...tops) - Math.min(...tops), `${where}: chip tops disagree (${tops.join(", ")})`)
        .toBeLessThanOrEqual(1);
      // SIDE BY SIDE, not stacked: each one starts where the previous ended.
      const spread = [...chips].sort((a, b) => a.left - b.left);
      for (let i = 1; i < spread.length; i++) {
        const before = spread[i - 1]!;
        const after = spread[i]!;
        expect(
          after.left,
          `${where}: ${before.label} (${before.left}..${before.right}) overlaps ${after.label} (${after.left}..${after.right})`,
        ).toBeGreaterThanOrEqual(before.right);
      }
      // AND WHEN THEY DO NOT FIT, THE ROW SCROLLS. This is the case that
      // separates "scrolls" from "happened to fit": five chips at 248 are
      // wider than the row, and the row has to say so in its own budget.
      const chipsWidth = spread[spread.length - 1]!.right - spread[0]!.left;
      if (chipsWidth > row.clientWidth) {
        expect(row.scrollWidth, `${where}: ${chipsWidth}px of chips in a ${row.clientWidth}px row that does not scroll`)
          .toBeGreaterThan(row.clientWidth);
      }

      // AND NO BUTTON PAINTS OUTSIDE ITSELF: a chip pressed to its floor still
      // clips its name, the card still clips its name, and neither draws over
      // the neighbour.
      for (const b of m.buttons) {
        expect(b.spill, `${where}: ${b.id} "${b.label}" paints ${b.spill}px past its own right edge`)
          .toBeLessThanOrEqual(1);
      }
    }
    // THE SCROLL ACTUALLY HAPPENED SOMEWHERE. If every case fitted, the "when
    // they do not fit" branch above never ran and the claim is untested.
    const scrolled = measures.filter((m) => m.row && m.row.scrollWidth > m.row.clientWidth + 1);
    expect(scrolled.map((m) => `${m.case}@${m.asked}`), "no width ever made the chip row scroll").not.toHaveLength(0);
  });

  test("CHIPS-02: every chip and the card are at least CHIP_TARGET_PX on both sides", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // Measured at 248: the narrowest column is where a button would be
    // squeezed under its floor.
    const cases = [
      { name: "populated", population: crowd(), expected: ["friend-chip", "friend-chip", "friend-chip", "identity-me-profile"] },
      { name: "alone", population: alone(), expected: ["identity-me-profile"] },
    ];
    const targets: Array<{ case: string; id: string; width: number; height: number }> = [];

    await stubIdentity(page, cases[0]!.population);
    await page.goto("/");
    for (const c of cases) {
      await stubIdentity(page, c.population);
      await setSidebarWidth(page, 248);
      await expect(page.getByTestId("friend-chip")).toHaveCount(c.expected.length - 1, { timeout: 20000 });
      const seen = (await bandGeometry(page)).buttons;
      // The whole set, not "some buttons": a band that lost a chip would
      // otherwise report a green measurement of what is left.
      expect(seen.map((s) => s.id).sort(), `${c.name}: buttons on screen`)
        .toEqual([...c.expected].sort());
      for (const s of seen) targets.push({ case: c.name, id: s.id, width: s.width, height: s.height });
    }
    persist("targets", { floor: CHIP_TARGET_PX, targets });

    for (const t of targets) {
      expect(t.height, `${t.case}/${t.id} is ${t.height}px tall`).toBeGreaterThanOrEqual(CHIP_TARGET_PX);
      expect(t.width, `${t.case}/${t.id} is ${t.width}px wide`).toBeGreaterThanOrEqual(CHIP_TARGET_PX);
    }
  });

  for (const scheme of ["dark", "light"] as const) {
    test(`CHIPS-03 (${scheme}): the ink reads over the chip's real background`, async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
      await page.emulateMedia({ colorScheme: scheme });
      // NO SHELL MOCK HERE, on purpose. Faking the Tauri bridge on a Mac host
      // adds `native-frost` to the document, which makes the chrome
      // translucent: the real ground is then the desktop behind the window,
      // and a DOM walk composites it over white and measures a grey that
      // nobody sees. The web ground is opaque and is what this gate reads;
      // the card still shows memory and CPU there, from the server's own
      // figures, so the numbers' ink is in the measurement all the same.
      await stubIdentity(page, populated(4));
      await page.goto("/");
      await setSidebarWidth(page, 256);
      // The theme really switched: Topics follows the system by default and
      // paints through the `.dark` class, so this reads the same signal the app
      // does instead of trusting the emulation.
      await expect
        .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(scheme === "dark");
      await expect(page.getByTestId("friend-chip")).toHaveCount(2, { timeout: 20000 });
      await expect(page.getByTestId("identity-me-profile").getByTestId("metrics-total")).toContainText(/MB|GB/, { timeout: 20000 });

      const readings: Array<{ state: string; label: string; ratio: number; color: string; bg: string }> = [];
      const read = async (state: string) => {
        for (const probe of await probeInk(page)) {
          const r = await contrastOf(page, probe.selector);
          readings.push({
            state,
            label: probe.label,
            ratio: Math.round(r.ratio * 100) / 100,
            color: r.color,
            bg: r.bg,
          });
        }
      };
      await read("populated");
      // Then the card alone: the same ink with no chips above it, which is
      // the state most installations spend the day in.
      await stubIdentity(page, alone());
      await page.reload();
      await expect(page.getByTestId("identity-me-profile")).toBeVisible({ timeout: 20000 });
      await expect(page.getByTestId("friend-chips")).toHaveCount(0);
      // The reload starts the card with no numbers: they are drawn when the
      // first /api/system/status answers, which on a loaded runner came after
      // the ink was read, and "not measured alone" failed a correct card. Same
      // wait as the populated state above.
      await expect(page.getByTestId("identity-me-profile").getByTestId("metrics-total")).toContainText(/MB|GB/, { timeout: 20000 });
      await read("alone");

      const violations = await runAxe(page);
      persist(`contrast-${scheme}`, { floor: AA_TESTO, readings, axe: violations });

      // EVERY SUBJECT WAS MEASURED, named rather than counted: a band that
      // painted no chip name, or no card name, would otherwise pass on
      // whatever text was left. A reading is labelled by the NEAREST testid
      // of the text it measured, so the card's name reads as `identity-name`
      // and its numbers as `metrics-total`, not as the card itself.
      const measured = (state: string, id: string) =>
        readings.some((r) => r.state === state && r.label.startsWith(id));
      expect(measured("populated", "friend-chip"), "no chip ink was measured").toBe(true);
      expect(measured("populated", "identity-name"), "no card name was measured with chips above it").toBe(true);
      // Since the figures became named chips (memory, CPU, frame rate: USERBAR-01) the nearest
      // testid of a number is its chip, `figure-*`, no longer `metrics-total`.
      const numbersMeasured = (state: string) => measured(state, "metrics-total") || measured(state, "figure-");
      expect(numbersMeasured("populated"), "the machine's numbers were not measured").toBe(true);
      expect(measured("alone", "identity-name"), "no card name was measured alone").toBe(true);
      expect(numbersMeasured("alone"), "the machine's numbers were not measured alone").toBe(true);
      for (const r of readings) {
        expect(
          r.ratio,
          `${scheme}/${r.state} ${r.label}: ${r.ratio}:1 (${r.color} on ${r.bg})`,
        ).toBeGreaterThanOrEqual(AA_TESTO);
      }
      expect(violations.map((v) => `${v.id}: ${v.help}`), `axe on the identity band (${scheme})`).toEqual([]);
    });
  }

  test("CHIPS-04: with nobody here there is no row, and the menu still lists the friends", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // The opposite of the rule the three old chips followed (they stayed at
    // zero so their place could be learned): this row is not the only way in,
    // so a permanent strip saying "nobody" would be reserving daily space for
    // the emptiest sentence in the app. The same people are one click away.
    await stubIdentity(page, friendsAway());
    await page.goto("/");
    await setSidebarWidth(page, 256);
    const card = page.getByTestId("identity-me-profile");
    await expect(card).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("friend-chips")).toHaveCount(0);
    await expect(page.getByTestId("friend-chip")).toHaveCount(0);
    await shootColumn(page, "nobody-here.png");

    // The card is still the door, and the friends are behind it: both of
    // them, present or not, which is what "the menu lists them" means.
    const menu = await openMenu(page);
    await menu.getByTestId("profile-menu-friends").click();
    // The list lives in the LEVEL beside the menu now (STATUSLINE-05), not
    // unfolded inside it.
    const friendsLevel = page.getByTestId("profile-menu-friends-menu");
    await expect(friendsLevel.getByTestId("presence-person")).toHaveCount(2);
    await expect(friendsLevel.locator('[data-testid="presence-person"][data-online="true"]')).toHaveCount(0);
    await expect(friendsLevel).toContainText("Anna Prova");
    await expect(friendsLevel).toContainText("Bruno Prova");
  });

  test("CHIPS-05: three friends here are three chips, and a chip is a door to that person", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    await stubIdentity(page, crowd());
    await page.goto("/");
    await setSidebarWidth(page, 248);
    const chips = page.getByTestId("friend-chip");
    await expect(chips).toHaveCount(3, { timeout: 20000 });
    // ONE PER PERSON, with the first name on the chip and the whole name on
    // the accessible name: short by design, and shortening must not make a
    // person unnameable. The name is the LAST span of the chip: the first is
    // the face, which spells the initials when there is no picture.
    const nameOf = (i: number) => chips.nth(i).locator("span").last();
    await expect(nameOf(0)).toHaveText("Anna");
    await expect(chips.nth(0)).toHaveAttribute("aria-label", "Anna Prova");
    await expect(nameOf(1)).toHaveText("Bruno");
    await expect(nameOf(2)).toHaveText("Carla");
    // AND THE ROW SCROLLS when the names outgrow it: five at 248, the
    // narrowest column, read from the row's own budget.
    await stubIdentity(page, throng());
    await setSidebarWidth(page, 248);
    await expect(chips).toHaveCount(5, { timeout: 20000 });
    const row = (await bandGeometry(page)).row!;
    expect(row.flexWrap).toBe("nowrap");
    expect(row.scrollWidth, `five chips in a ${row.clientWidth}px row: scrollWidth ${row.scrollWidth}`)
      .toBeGreaterThan(row.clientWidth);
    await shootColumn(page, "five-here-248.png");

    // A chip leads to THAT person: a count could only lead to a list.
    await chips.nth(0).click();
    const pane = page.getByTestId("profile-pane");
    await expect(pane).toBeVisible({ timeout: 20000 });
    await expect(pane).toContainText("Anna Prova", { timeout: 20000 });
  });

  test("CHIPS-06: the card says the first name, and keeps the whole one within reach", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // The surname is the half a 240px column truncates anyway: it stays on
    // the tooltip, on the accessible name and in the account block, so
    // nothing is lost, it is just not shouted.
    await stubIdentity(page, populated());
    await page.goto("/");
    const card = page.getByTestId("identity-me-profile");
    await expect(card).toBeVisible({ timeout: 20000 });
    await expect(card.getByTestId("identity-name")).toHaveText("Utente", { timeout: 20000 });
    await expect(card).toHaveAttribute("aria-label", "Utente Locale");
    await expect.poll(() => card.getAttribute("title")).toContain("Utente Locale");
  });

  test("CHIPS-07: memory and CPU are on the card, without opening anything", async ({ page }) => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    await withMachineNumbers(page);
    await stubIdentity(page, populated());
    await page.goto("/");
    const card = page.getByTestId("identity-me-profile");
    await expect(card).toBeVisible({ timeout: 20000 });
    const numbers = card.getByTestId("metrics-total");
    // Megabytes (or gigabytes past a thousand) and a percentage, on the card,
    // with the menu closed: "is it fine" is the question that gets asked all
    // day, and it must not cost a gesture.
    await expect(numbers).toContainText(/\d+(\.\d+)?\s?(MB|GB)/, { timeout: 20000 });
    await expect(numbers).toContainText(/\d+%/);
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
    // And the dot, whose tint is the verdict, is on the same card.
    await expect(card.getByTestId("connection-status")).toBeVisible();
  });

  test("CHIPS-08: the delivery clip, the band at the three widths", async () => {
    test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
    // No video outside `E2E_CLIP=1`: the same code path runs either way, so the
    // clip never proves a road the gate does not walk.
    await clipDiConsegna({
      nome: "identity-chips-tour",
      dir: resolve(__dirname, "../..", SHOTS),
      context: {
        baseURL: E2E_BASE,
        locale: "it-IT",
        viewport: { width: 1180, height: 760 },
        reducedMotion: "reduce",
      },
      // Reaching a paired app with three friends here is setup: it runs on a
      // page whose video is thrown away.
      prologo: async (p) => {
        await stubIdentity(p, crowd());
        await p.goto("/");
        await expect(p.getByTestId("friend-chip")).toHaveCount(3, { timeout: 20000 });
      },
      scena: async (p) => {
        await stubIdentity(p, crowd());
        await p.goto("/");
        await expect(p.getByTestId("identity-block")).toBeVisible({ timeout: 20000 });
        for (const width of WIDTHS) {
          await setSidebarWidth(p, width);
          await beat(p, 1300);
        }
        await p.getByTestId("identity-me-profile").click();
        await expect(p.getByTestId("profile-menu")).toBeVisible();
        await beat(p, 2200);
      },
    });
  });
});

/**
 * THE TWO DELIVERY SHOTS, at the sizes the card asks for: a desktop at
 * 1440x900 with the chips and the card (and once more with the menu open),
 * and a phone at 390x844. They are evidence, not measurements: the numbers
 * are read above, these are what a reviewer looks at.
 */
test.describe("delivery shots", () => {
  test.describe("desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 } });
    test("desktop-1440: chips and card, then the menu open", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "STATUSLINE-04" });
      // No shell mock: on a Mac host it would frost the chrome (see CHIPS-03)
      // and the shot would show a glass nobody asked for. The server's own
      // figures put memory and CPU on the card anyway.
      await stubIdentity(page, crowd());
      await page.goto("/");
      await expect(page.getByTestId("friend-chip")).toHaveCount(3, { timeout: 20000 });
      await expect(page.getByTestId("identity-me-profile").getByTestId("metrics-total")).toContainText(/MB|GB/, { timeout: 20000 });
      mkdirSync(REDESIGN_SHOTS, { recursive: true });
      await page.screenshot({ path: join(REDESIGN_SHOTS, "desktop-1440.png") });
      await openMenu(page);
      await page.screenshot({ path: join(REDESIGN_SHOTS, "desktop-1440-menu-open.png") });
    });
  });

  test.describe("phone", () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test("mobile-390: the column is a drawer, the title is the door", async ({ page }) => {
      test.info().annotations.push({ type: "spec", description: "SIDEBAR-STATUS-01" });
      await stubIdentity(page, crowd());
      await page.goto("/");
      const column = page.locator('[aria-label="Topics sidebar"]');
      await column.waitFor({ state: "attached", timeout: 20_000 });
      // The drawer opens with the shortcut when it is not already open: the
      // button that opens it sits inside the closed column, off screen.
      const open = async () => Math.round((await column.boundingBox())?.x ?? -999) === 0;
      if (!(await open())) await page.keyboard.press("ControlOrMeta+b");
      await expect.poll(open, { timeout: 5_000 }).toBe(true);
      // No identity band on the phone: the door is the Topics menu in the Profile pane.
      await expect(page.getByTestId("identity-me-profile")).toHaveCount(0);
      await expect((await openPhoneHomeTools(page)).getByTestId("sidebar-topics-menu")).toBeVisible({ timeout: 10_000 });
      mkdirSync(REDESIGN_SHOTS, { recursive: true });
      await page.screenshot({ path: join(REDESIGN_SHOTS, "mobile-390.png") });
    });
  });
});
