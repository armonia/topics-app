/**
 * The halo of a focused field lies 3 px outside it (LAYOUT-FOCUS-01), so two
 * things can spoil it without any field being wrong: a container that clips, and
 * a control too near. Both are read here from the geometry of every text field on
 * screen, not from the one that happens to have the focus.
 */
import { expect, type Page } from "@playwright/test";

type Room = { read: number; faults: string[] };

/**
 * One line per spoiled field: who it is, which side, who cuts or is touched. Empty =
 * every halo has its room. Read until the place of every field stops changing: a
 * panel still coming in has no geometry of its own yet.
 */
export async function haloFaults(page: Page, scope = "body"): Promise<Room> {
  let last = await readRoom(page, scope);
  await expect.poll(async () => {
    const now = await readRoom(page, scope);
    const still = now.places === last.places;
    last = now;
    return still;
  }, { message: "the fields come to rest", intervals: [150, 150, 250] }).toBe(true);
  return { read: last.read, faults: last.faults };
}

function readRoom(page: Page, scope: string): Promise<Room & { places: string }> {
  return page.evaluate((within) => {
    const HALO = 3;
    const TEXT = "textarea, select, input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color], [type=button], [type=submit], [type=hidden])";
    const seen = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 4;
    const name = (el: Element) => (el as HTMLElement).dataset?.testid ?? el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? `${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "").split(" ").slice(0, 6).join(".")}`;
    const controls = [...document.querySelectorAll(`button, a[href], ${TEXT}`)].filter(seen);
    const faults: string[] = [];
    const places: string[] = [];
    for (const field of document.querySelectorAll(`${within} :is(${TEXT})`)) {
      if (!seen(field) || field.matches("[data-sole-field], .xterm *")) continue;
      const wearer = field.closest(".focus-box") ?? field;
      const r = wearer.getBoundingClientRect();
      places.push([r.x, r.y, r.width, r.height].map(Math.round).join());
      for (let el = wearer.parentElement, from: Element = wearer; el && el !== document.documentElement; from = el, el = el.parentElement) {
        if (getComputedStyle(from).position === "fixed") break;
        const s = getComputedStyle(el);
        const paint = /paint|strict|content/.test(s.contain);
        const b = el.getBoundingClientRect();
        const left = b.left + el.clientLeft, top = b.top + el.clientTop;
        const sides: [string, boolean, number][] = [
          ["left", paint || s.overflowX !== "visible", r.left - left],
          ["right", paint || s.overflowX !== "visible", left + el.clientWidth - r.right],
          ["top", paint || s.overflowY !== "visible", r.top - top],
          ["bottom", paint || s.overflowY !== "visible", top + el.clientHeight - r.bottom],
        ];
        // A field scrolled past the edge is not at its place: its own cut says nothing.
        for (const [side, clips, room] of sides) if (clips && room > -1 && room < HALO - 0.5) faults.push(`${name(field)}: ${side} cut, ${room.toFixed(1)} px of room in ${name(el)}`);
      }
      for (const other of controls) {
        if (wearer.contains(other) || other.contains(wearer)) continue;
        const o = other.getBoundingClientRect();
        // What lies under an open panel is near on paper only.
        // Asked at its nearest point: a button may stick out of the panel elsewhere.
        const near = (at: number, from: number, to: number) => Math.min(Math.max(at, from + 1), to - 1);
        const top = document.elementFromPoint(near(r.left + r.width / 2, o.left, o.right), near(r.top + r.height / 2, o.top, o.bottom));
        if (top && !other.contains(top) && !top.contains(other)) continue;
        const dx = Math.max(o.left - r.right, r.left - o.right), dy = Math.max(o.top - r.bottom, r.top - o.bottom);
        const gap = Math.max(dx, dy);
        if (gap > -1 && gap < HALO - 0.5) faults.push(`${name(field)}: touches ${name(other)}, ${gap.toFixed(1)} px away`);
      }
    }
    return { read: places.length, faults: [...new Set(faults)], places: places.join(" ") };
  }, scope);
}
