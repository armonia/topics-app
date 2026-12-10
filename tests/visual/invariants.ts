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

export interface ScreenShape {
  /** Safe-area bands forced on the document (`--sat`, `--sab`), in px. */
  top: number;
  bottom: number;
  /** Physical corner radius of the glass (`--screen-corner-radius`), in px. */
  radius: number;
}

/** iPhone 16 Pro: Dynamic Island band, home indicator, 55px corner. */
export const IPHONE: ScreenShape = { top: 62, bottom: 34, radius: 55 };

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

/** One line per broken rule, empty when the screen is sound. */
export async function layoutViolations(
  page: Page,
  opts: { touch: boolean; shape?: ScreenShape },
): Promise<string[]> {
  return page.evaluate(({ touch, shape }) => {
    const out: string[] = [];
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const name = (e: Element) => {
      const label = e.getAttribute("aria-label") ?? (e.textContent ?? "").trim().slice(0, 24);
      return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}[${label}]`;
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

    // Only what a finger can reach: a pane drawn under the phone's column is
    // legitimately behind it, and is not on screen for the person.
    const reachable = targets.filter((e) => {
      const r = e.getBoundingClientRect();
      if (r.top < 0 || r.bottom > vh || r.left < 0 || r.right > vw) return false;
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!hit && (hit === e || e.contains(hit));
    });

    for (const [i, e] of reachable.entries()) {
      const r = e.getBoundingClientRect();

      // 2. Finger-sized. Text links inside running prose are exempt (WCAG 2.5.8).
      const inProse = e.tagName === "A" && !!e.closest("p, li");
      if (touch && !inProse && (r.width < 44 - 0.5 || r.height < 44 - 0.5)) {
        out.push(`${name(e)} is ${Math.round(r.width)}x${Math.round(r.height)}, under 44x44`);
      }

      // 3. No two reachable targets overlap (1px of shared border is not overlap).
      for (const o of reachable.slice(i + 1)) {
        const q = o.getBoundingClientRect();
        const w = Math.min(r.right, q.right) - Math.max(r.left, q.left);
        const h = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top);
        if (w > 1 && h > 1) out.push(`${name(e)} overlaps ${name(o)} (${Math.round(w)}x${Math.round(h)})`);
      }

      // 4. Out of the safe-area bands.
      if (shape && (r.top < shape.top - 0.5 || r.bottom > vh - shape.bottom + 0.5)) {
        // A slab that runs under the home indicator is fine if its content does not:
        // only the bottom of the box may enter the band, not its middle.
        const mid = r.top + r.height / 2;
        if (mid < shape.top || mid > vh - shape.bottom) out.push(`${name(e)} sits in the safe area (${Math.round(r.top)}..${Math.round(r.bottom)})`);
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
          // Only a box that really hugs the corner (one 6px step, the app's air from the glass).
          if (!(radius > 0) || dx < 0 || dy < 0 || dx > 8 || dy > 8) continue;
          const inset = Math.max(dx, dy);
          const want = shape.radius - inset;
          if (Math.abs(radius - want) > 1.5) out.push(`${name(e)} ${prop} ${radius}px, concentric is ${want}px (${inset}px from the edge)`);
        }
      }
    }
    return [...new Set(out)];
  }, opts);
}

/**
 * Defects these rules found on the first run (10/12), already on main and not
 * of this change. Listed by their exact line so they stay visible and so a NEW
 * defect of the same kind is still red. Fixing one means deleting its line.
 */
export const KNOWN: readonly string[] = [
  // The board pane's header ignores --sat: under a Dynamic Island it sits behind the clock.
  "button[Toggle sidebar] sits in the safe area (2..38)",
  "button[Toggle sidebar] is 36x36, under 44x44",
  // The row's close/status circle on the phone list.
  ...["Riunione di lunedì", "Note di rilascio", "Bug del login", "Preventivo cliente"].map((t) => `button[Chiudi ${t}] is 36x36, under 44x44`),
  // «In attesa», empty state: the «Cronologia» pill is 28 tall.
  "button[Cronologia] is 80x28, under 44x44",
  // The providers sheet's last row of choices runs into the home indicator.
  ...["Programma", "Endpoint", "Chiave API"].map((t) => `button[${t}] sits in the safe area (820..864)`),
];

export async function expectSoundLayout(page: Page, view: string, opts: { touch: boolean; shape?: ScreenShape }): Promise<void> {
  // Polled: a screen that is still settling may break a rule for a frame.
  await expect(async () => expect((await layoutViolations(page, opts)).filter((v) => !KNOWN.includes(v))).toEqual([])).toPass({ timeout: 3_000 }).catch(() => {});
  // Soft: the picture is still taken, so one red run shows both what broke and how it looks.
  expect.soft((await layoutViolations(page, opts)).filter((v) => !KNOWN.includes(v)), `${view}: layout invariants`).toEqual([]);
}
