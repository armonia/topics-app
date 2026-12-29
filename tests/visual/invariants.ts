/**
 * The few layout rules that never change, measured on the whole DOM.
 *
 * Why this file exists: the phone specs used to pin the geometry of named
 * elements (this button 6px from that edge, that icon centred ±1px). Every
 * deliberate redesign broke them, 15 at a time, and they still missed what
 * nobody had thought to pin. The picture is now checked by the screenshot
 * baselines (tests/visual/screens.spec.ts); what stays an assertion is only
 * what is true of ANY screen, whatever moves on it:
 *
 *   1. nothing scrolls sideways that was not built to (overflow-x on purpose);
 *   2. on a touch screen every target is at least 44x44 CSS px;
 *   3. no two targets a finger can reach overlap;
 *   4. no target sits inside the safe-area bands (status bar, home indicator);
 *   5. a box that hugs a screen corner has a concentric radius:
 *      screen radius minus its distance from the edge.
 *
 * No testid appears here: a rule that names an element is a picture, and the
 * picture belongs to the baseline.
 */
import { expect, type Page } from "@playwright/test";
import knownDefects from "./known.json";

export interface ScreenShape {
  /** Safe-area bands forced on the document (`--sat`, `--sab`), in px. */
  top: number;
  bottom: number;
  /** Physical corner radius of the glass (`--screen-corner-radius`), in px. */
  radius: number;
}

/** iPhone 16 Pro: Dynamic Island band, home indicator, 55px corner. */
export const IPHONE: ScreenShape = { top: 62, bottom: 34, radius: 55 };

/** A square screen with no notch (an old iPhone, a desktop browser narrowed):
 *  same code, radius 0, so whatever hugs a corner must be square too. */
export const SQUARE: ScreenShape = { top: 0, bottom: 0, radius: 0 };

/** Headless browsers have no notch: force the CSS variables the app reads. */
export async function forceScreenShape(page: Page, shape: ScreenShape): Promise<void> {
  await page.evaluate((s) => {
    const st = document.documentElement.style;
    st.setProperty("--sat", `${s.top}px`);
    st.setProperty("--sab", `${s.bottom}px`);
    st.setProperty("--screen-corner-radius", `${s.radius}px`);
    window.dispatchEvent(new Event("resize"));
  }, shape);
}

/** The air between the glass and whatever hugs a screen corner (design system step). */
const CORNER_STEP = 6;
/** How close to both edges a rounded corner must be to belong to the screen corner:
 *  four steps, so a margin of 14 is still judged (and red) while a card 40px up is not. */
const CORNER_ZONE = 4 * CORNER_STEP;

/** One line per broken rule, empty when the screen is sound. */
export async function layoutViolations(
  page: Page,
  opts: { touch: boolean; shape?: ScreenShape },
): Promise<string[]> {
  return page.evaluate(({ touch, shape, CORNER_STEP, CORNER_ZONE }) => {
    const out: string[] = [];
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const name = (e: Element) => {
      const label = e.getAttribute("aria-label") ?? (e.textContent ?? "").trim().slice(0, 24);
      // The title tells apart, in the key, two anonymous controls of the same size, but
      // it is no name: the phone never shows it, so the control stays «button[]».
      const title = label ? "" : e.getAttribute("title")?.trim().slice(0, 24);
      return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}[${label}]${title ? `(title: ${title})` : ""}`;
    };
    const visible = (e: Element) => {
      const r = e.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const s = getComputedStyle(e);
      if (s.visibility === "hidden" || Number(s.opacity) === 0) return false;
      if (e.closest("[aria-hidden=true], [inert]")) return false;
      return r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    };
    /** Inside a box that scrolls or clips sideways: its own business. */
    const inSideScroller = (e: Element) => {
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if (ox !== "visible") return true;
      }
      return false;
    };

    // 1. Sideways scroll.
    const root = document.documentElement;
    if (root.scrollWidth > vw || document.body.scrollWidth > vw) {
      out.push(`page scrolls sideways: ${Math.max(root.scrollWidth, document.body.scrollWidth)} > ${vw}`);
    }
    for (const e of Array.from(document.querySelectorAll("body *"))) {
      if (!visible(e) || inSideScroller(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.right > vw + 1 || r.left < -1) out.push(`${name(e)} pokes out of the screen (${Math.round(r.left)}..${Math.round(r.right)})`);
    }

    const targets = Array.from(
      document.querySelectorAll(
        "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=menuitem], [role=switch], [role=checkbox], [role=link]",
      ),
    ).filter((e) => visible(e) && !(e as HTMLButtonElement).disabled && !e.parentElement?.closest("button, a[href], [role=button]"));

    /** Scrolled out of its own list: not drawn there, so no finger and no band
     *  can meet it. A row still partly inside the list counts as before. */
    const scrolledAway = (e: Element) => {
      const r = e.getBoundingClientRect();
      for (let p: Element | null = e; p && p !== document.body; p = p.parentElement) {
        const s = getComputedStyle(p);
        // A fixed box is not cut by the lists around it.
        if (s.position === "fixed") return false;
        if (p !== e && (s.overflowY === "auto" || s.overflowY === "scroll")) {
          const c = p.getBoundingClientRect();
          if (r.bottom <= c.top || r.top >= c.bottom) return true;
        }
      }
      return false;
    };

    // What a finger can reach: a pane drawn under the phone's column is behind
    // it. Only the overlap rule is limited to these; size and safe area are
    // checked on every target on screen, covered or not, so a button hidden
    // under the island's veil is still red.
    // Any part on screen counts: a target pushed 2px above the top edge is in the
    // status bar, not off screen (the Profile's reopen button hid there, 10/12).
    const onScreen = targets.filter((e) => !scrolledAway(e));
    const reachable = onScreen.filter((e) => {
      const r = e.getBoundingClientRect();
      if (r.top < 0 || r.bottom > vh || r.left < 0 || r.right > vw) return false;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && (hit === e || e.contains(hit));
    });

    for (const e of onScreen) {
      const r = e.getBoundingClientRect();

      // 0. Every target has an accessible name: an anonymous control is a defect of
      // its own, and it is what keeps the lines below telling two controls apart.
      const accessible = (e.getAttribute("aria-label") ?? "").trim() || (e.getAttribute("aria-labelledby") ?? "").trim() || (e.textContent ?? "").trim() || ((e as HTMLInputElement).placeholder ?? "").trim();
      if (!accessible) out.push(`${name(e)} has no accessible name`);

      // 2. Finger-sized. Text links inside running prose are exempt (WCAG 2.5.8).
      const inProse = e.tagName === "A" && !!e.closest("p, li");
      if (touch && !inProse && (r.width < 44 - 0.5 || r.height < 44 - 0.5)) {
        out.push(`${name(e)} is ${Math.round(r.width)}x${Math.round(r.height)}, under 44x44`);
      }

      // 4. Out of the safe-area bands.
      if (shape && (r.top < shape.top - 0.5 || r.bottom > vh - shape.bottom + 0.5)) {
        // A slab that runs under the home indicator is fine if its content does not:
        // only the bottom of the box may enter the band, not its middle.
        const mid = r.top + r.height / 2;
        if (r.top < shape.top - 0.5 || mid > vh - shape.bottom) out.push(`${name(e)} sits in the safe area (${Math.round(r.top)}..${Math.round(r.bottom)})`);
      }
    }

    // 3. No two reachable targets overlap (1px of shared border is not overlap).
    for (const [i, e] of reachable.entries()) {
      const r = e.getBoundingClientRect();
      for (const o of reachable.slice(i + 1)) {
        const q = o.getBoundingClientRect();
        const w = Math.min(r.right, q.right) - Math.max(r.left, q.left);
        const h = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top);
        if (w > 1 && h > 1) out.push(`${name(e)} overlaps ${name(o)} (${Math.round(w)}x${Math.round(h)})`);
      }
    }

    // 5. Concentric corners: a rounded box near a screen corner follows the glass.
    if (shape) {
      for (const e of Array.from(document.querySelectorAll("body *"))) {
        if (!visible(e)) continue;
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        const corners: [string, number, number][] = [
          ["border-bottom-left-radius", r.left, vh - r.bottom],
          ["border-bottom-right-radius", vw - r.right, vh - r.bottom],
        ];
        for (const [prop, dx, dy] of corners) {
          const radius = parseFloat(s.getPropertyValue(prop));
          // A rounded box whose corner lies in the corner zone hugs that corner,
          // whatever its distance inside it: it must stand one design-system step (6px) from
          // both edges and be concentric, screen radius minus 6. Any other margin is red.
          // Boxes under 24px are glyphs and dots inside a control, not the control.
          // A square screen has no glass curve to follow: a control's own rounding is free there.
          if (!(radius > 0) || !(shape.radius > 0) || Math.min(r.width, r.height) < 24 || dx < 0 || dy < 0 || dx >= CORNER_ZONE || dy >= CORNER_ZONE) continue;
          if (Math.abs(dx - CORNER_STEP) > 0.5 || Math.abs(dy - CORNER_STEP) > 0.5) {
            out.push(`${name(e)} ${prop}: ${Math.round(dx)}x${Math.round(dy)}px from the corner, the step is ${CORNER_STEP}px`);
            continue;
          }
          const want = shape.radius - CORNER_STEP;
          if (Math.abs(radius - want) > 1.5) out.push(`${name(e)} ${prop} ${radius}px, concentric is ${want}px`);
        }
      }
    }
    // Every occurrence counts: two anonymous 28x28 buttons are two defects (the ratchet counts them).
    return out;
  }, { ...opts, CORNER_STEP, CORNER_ZONE });
}

/**
 * Defects these rules find that belong to an open card: one entry per screen
 * and exact line (selector, measure), with the card that closes them. It is a
 * ratchet: a defect not listed is red, and a listed one that no longer fires is
 * red too until its line is deleted, so the list only goes down. Regenerate the
 * candidates with `bash scripts/visual-known.sh <card>` (prints every unlisted
 * line of the last visual run as an entry). The entries live in ./known.json.
 */
export interface KnownDefect {
  view: string;
  line: string;
  /** How many times the line fires on that screen: a second identical defect is new. */
  count: number;
  card: string;
}
export const KNOWN: readonly KnownDefect[] = knownDefects;

const tally = (lines: readonly string[]) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
};

/**
 * The ratchet, apart so a unit test can drive it. It counts: a line that fires more
 * times than listed is new (once per extra occurrence), fewer times is stale.
 */
export function ratchet(view: string, found: readonly string[], known: readonly KnownDefect[] = KNOWN): { fresh: string[]; stale: string[] } {
  const listed = new Map<string, number>();
  for (const k of known) if (k.view === view) listed.set(k.line, (listed.get(k.line) ?? 0) + k.count);
  const seen = tally(found);
  const fresh: string[] = [];
  const stale: string[] = [];
  for (const [line, n] of seen) for (let i = listed.get(line) ?? 0; i < n; i++) fresh.push(line);
  for (const [line, n] of listed) for (let i = seen.get(line) ?? 0; i < n; i++) stale.push(line);
  return { fresh, stale };
}

/** One machine-readable line per screen and line, with its count: scripts/visual-known.sh reads them. */
function logCandidates(view: string, found: readonly string[]): void {
  for (const [line, count] of tally(found)) console.log(`KNOWN-CANDIDATE ${JSON.stringify({ view, line, count })}`);
}

export async function expectSoundLayout(page: Page, view: string, opts: { touch: boolean; shape?: ScreenShape }): Promise<void> {
  // Polled: a screen that is still settling may break a rule for a frame.
  // Soft: the picture is still taken, so one red run shows both what broke and how it looks.
  const layout = KNOWN.filter((k) => !k.line.endsWith("shows no focus ring"));
  const read = async () => ratchet(view, await layoutViolations(page, opts), layout);
  // Polled until the reading holds still for a second (a pane restored behind the
  // column mounts late, and its targets count too), at most ten seconds.
  let r = await read();
  let since = Date.now();
  for (const end = Date.now() + 10_000; Date.now() < end && Date.now() - since < 1_000; ) {
    await page.waitForTimeout(250);
    const next = await read();
    if (JSON.stringify(next) !== JSON.stringify(r)) since = Date.now();
    r = next;
    if (r.fresh.length === 0 && r.stale.length === 0) break;
  }
  if (r.fresh.length > 0 || r.stale.length > 0) logCandidates(view, await layoutViolations(page, opts));
  expect.soft(r.fresh, `${view}: layout invariants (new defects)`).toEqual([]);
  expect.soft(r.stale, `${view}: KNOWN entries that no longer fire, delete them`).toEqual([]);
}

/**
 * Whether a focused field with no ring is a defect. One exception: a field that
 * declares itself the only one of its surface (`data-sole-field`) and really is
 * the single visible text field of its dialog, where the caret is mark enough.
 * `dialogFields` is null when no dialog holds it.
 */
export function lacksFocusRing(field: { ring: boolean; declaredSole: boolean; dialogFields: number | null }): boolean {
  return !field.ring && !(field.declaredSole && field.dialogFields === 1);
}

const TEXT_FIELDS = "input:not([type=hidden]):visible, textarea:visible, [contenteditable=true]:visible";

/**
 * The pictures are taken with nothing focused (the ring depends on timing), so
 * the keyboard focus is checked here instead: every visible text field shows an
 * outline or a ring when it takes focus from the keyboard (see `lacksFocusRing`).
 */
export async function expectVisibleFocus(page: Page, view: string): Promise<void> {
  const fields = page.locator(TEXT_FIELDS);
  const missing: string[] = [];
  for (const field of await fields.all()) {
    await field.focus();
    await page.keyboard.press("Shift");
    const ring = await field.evaluate((e) => {
      const s = getComputedStyle(e);
      const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
      const shadow = s.boxShadow !== "none" && s.boxShadow !== "";
      let parentRing = false;
      for (let p = e.parentElement, i = 0; p && i < 3; p = p.parentElement, i++) {
        const ps = getComputedStyle(p);
        if ((ps.outlineStyle !== "none" && parseFloat(ps.outlineWidth) > 0) || (ps.boxShadow !== "none" && ps.boxShadow !== "")) parentRing = true;
      }
      return outline || shadow || parentRing;
    });
    const declaredSole = (await field.getAttribute("data-sole-field")) !== null;
    const dialog = field.locator('xpath=ancestor::*[@role="dialog"][1]');
    const dialogFields = (await dialog.count()) > 0 ? await dialog.locator(TEXT_FIELDS).count() : null;
    if (lacksFocusRing({ ring, declaredSole, dialogFields })) missing.push(await field.evaluate((e) => `${e.tagName.toLowerCase()}[${e.getAttribute("aria-label") ?? e.getAttribute("placeholder") ?? ""}] shows no focus ring`));
  }
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const r = ratchet(view, missing, KNOWN.filter((k) => k.line.endsWith("shows no focus ring")));
  if (r.fresh.length > 0 || r.stale.length > 0) logCandidates(view, missing);
  expect.soft(r.fresh, `${view}: keyboard focus visible (new defects)`).toEqual([]);
  expect.soft(r.stale, `${view}: KNOWN focus entries that no longer fire, delete them`).toEqual([]);
}
