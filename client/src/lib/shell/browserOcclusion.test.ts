/**
 * @covers OCCLUSION-01, LAYOUT-38, IDLE-08
 */
import { test, expect, describe, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  slotIntersectsRects,
  decideFreeze,
  overlayPaints,
  onOcclusionChange,
  currentOverlays,
  startObserver,
  stopObserver,
  OVERLAY_SELECTOR,
  type OverlayRect,
} from './browserOcclusion';
import { MODAL_PANEL } from '../modalStyles';
import { POPOVER_SURFACE, POPOVER_PANEL, POPOVER_SHEET } from '../popoverStyles';

const slot = { x: 100, y: 100, width: 200, height: 200 }; // covers 100..300 × 100..300

test('an overlay overlapping the slot intersects', () => {
  const o: OverlayRect = { left: 250, top: 250, right: 350, bottom: 350 }; // overlaps the corner
  expect(slotIntersectsRects(slot, [o])).toBe(true);
});

test('an overlay fully inside the slot intersects', () => {
  const o: OverlayRect = { left: 150, top: 150, right: 180, bottom: 180 };
  expect(slotIntersectsRects(slot, [o])).toBe(true);
});

test('an overlay nowhere near the slot does NOT intersect (the key non-kludge case)', () => {
  const toolbarMenu: OverlayRect = { left: 0, top: 0, right: 80, bottom: 60 }; // top-left, far from the pane
  expect(slotIntersectsRects(slot, [toolbarMenu])).toBe(false);
});

test('edge-touching (shared border, zero overlap area) does NOT count as intersecting', () => {
  const flush: OverlayRect = { left: 300, top: 100, right: 400, bottom: 300 }; // left edge == slot right edge
  expect(slotIntersectsRects(slot, [flush])).toBe(false);
});

test('any one of several overlays intersecting is enough', () => {
  const far: OverlayRect = { left: 0, top: 0, right: 10, bottom: 10 };
  const over: OverlayRect = { left: 120, top: 120, right: 140, bottom: 140 };
  expect(slotIntersectsRects(slot, [far, over])).toBe(true);
});

test('a zero-area slot is never occluded', () => {
  const o: OverlayRect = { left: 0, top: 0, right: 9999, bottom: 9999 };
  expect(slotIntersectsRects({ x: 100, y: 100, width: 0, height: 0 }, [o])).toBe(false);
});

test('no overlays → not occluded', () => {
  expect(slotIntersectsRects(slot, [])).toBe(false);
});

// ── Structural invariant for checklist point 11: modals render ABOVE the
// native browser pane. The pane composites over the DOM, so a modal is only
// lifted above it when the occlusion tracker recognises the modal CARD as an
// overlay (freeze-frame path in useTauriBrowser). That recognition hinges on
// the modal's own markup matching OVERLAY_SELECTOR. These tests lock that
// link so a refactor that drops `native-occlude` from MODAL_PANEL — or the
// `.glass-surface` marker from popovers — fails HERE instead of silently
// leaving Settings & co. hidden behind a browser pane on Tauri.

/** The node, mounted, answering `Element.matches` on a runtime with no DOM.
 *
 *  `bun test` has no document: `document`, `Element` and `DOMParser` are all
 *  undefined (probed on bun 1.3.8), so the element is parsed by `HTMLRewriter`,
 *  which is a real CSS selector engine and therefore reads ATTRIBUTES and not
 *  only class tokens. One element is mounted alone, so "the selector matched
 *  something" and "this element matches" are the same sentence.
 *
 *  It replaces a helper that filtered the selector down to its `.class` tokens.
 *  A negative contract written that way is born blind: turning the zoom
 *  container into a modal surface is done with `role="dialog"`, and a
 *  class-token filter never sees an attribute, so the contract would have
 *  stayed green on the one regression it claims to catch (LAYOUT-38). */
function mount(html: string): { matches(selector: string): boolean } {
  return {
    matches(selector: string): boolean {
      let hit = false;
      new HTMLRewriter().on(selector, { element() { hit = true; } }).transform(html);
      return hit;
    },
  };
}

/** A bare element carrying just a class string: the shape of the shared style
 *  constants, which are className values and nothing else. */
function mountWithClass(className: string): { matches(selector: string): boolean } {
  return mount(`<div class="${className}"></div>`);
}

test('MODAL_PANEL (Settings & every full-screen dialog) is recognised as an overlay', () => {
  // MODAL_PANEL must carry a class in OVERLAY_SELECTOR (currently `native-occlude`),
  // otherwise a Settings modal would NOT freeze the native pane and would render
  // BEHIND it on Tauri.
  expect(MODAL_PANEL).toContain('native-occlude');
  expect(mountWithClass(MODAL_PANEL).matches(OVERLAY_SELECTOR)).toBe(true);
});

test('POPOVER_SURFACE (context menus / dropdowns) is recognised as an overlay', () => {
  // Menus use `.glass-surface` (in OVERLAY_SELECTOR), so a right-click menu over
  // a browser pane also lifts above it.
  expect(mountWithClass(POPOVER_SURFACE).matches(OVERLAY_SELECTOR)).toBe(true);
});

test('a modal card overlapping a browser-pane slot is detected as occluding it', () => {
  // End-to-end of the two halves: a modal-sized rect centred over the pane slot
  // intersects → freeze fires → the modal composites over the still.
  const modalOverPane: OverlayRect = { left: 120, top: 120, right: 280, bottom: 280 };
  expect(slotIntersectsRects(slot, [modalOverPane])).toBe(true);
});

// ── Guardrail for the unified `Menu` primitive (dropdown-unification). Every
// menu built on `Menu` carries BOTH a `.glass-surface` (via POPOVER_*) and a
// `role="menu"`/`"listbox"` container. Either alone is enough to match
// OVERLAY_SELECTOR, so a menu can't accidentally render behind a native pane.
// These lock the two halves of that marker so a refactor that drops the glass
// token from a POPOVER_* surface, or the role from OVERLAY_SELECTOR, fails HERE.

test('every POPOVER_* surface carries the glass-surface occlusion marker', () => {
  // Menu uses POPOVER_SURFACE (desktop) and POPOVER_SHEET (mobile); POPOVER_PANEL
  // backs the header/scroll pickers. All three must stay recognisable overlays.
  for (const surface of [POPOVER_SURFACE, POPOVER_PANEL, POPOVER_SHEET]) {
    expect(surface).toContain('glass-surface');
    expect(mountWithClass(surface).matches(OVERLAY_SELECTOR)).toBe(true);
  }
});

test('OVERLAY_SELECTOR matches the tooltip role, so a hint over a native pane is seen', () => {
  // The tooltip component portals a `role="tooltip"` node. Read on
  // 2026-09-04: the hints on the browser toolbar painted under the webview.
  expect(OVERLAY_SELECTOR).toContain('[role="tooltip"]');
  for (const file of ['../../components/Shared/TooltipDelegate.tsx']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    expect(src, file).toContain('role="tooltip"');
  }
});

test('OVERLAY_SELECTOR matches the Menu container roles', () => {
  // Menu sets role="menu" (action menus) or role="listbox" (pickers) on its
  // panel; both must be in the selector so the role alone lifts the menu.
  expect(OVERLAY_SELECTOR).toContain('[role="menu"]');
  expect(OVERLAY_SELECTOR).toContain('[role="listbox"]');
});

// ── The other direction: what must NOT be recognised (LAYOUT-38) ────────────
// Pane zoom is LAYOUT, not a modal. It changes the weights of the split tree
// and paints a frame around the surviving cell; it does not portal anything and
// it does not open a dialog. If its container or its scrim ever matched
// OVERLAY_SELECTOR, the tracker would read them as an overlay covering the
// whole surface: `decideFreeze` is a pure rectangle intersection, so the pane
// the gesture exists to enlarge would turn into a still image of itself the
// instant it was enlarged. The one-line way to cause that is `role="dialog"`,
// which is exactly what the old class-token helper could not see.
//
// The nodes are mounted here rather than imported from the component: the
// contract is on the SHAPE of the markup, not on the wiring, and it has to hold
// the day somebody writes it (or rewrites it) somewhere else.

/** The frame the zoom paints, as the surface renders it: the split surface
 *  carrying `data-pane-zoom`, and the stage that holds the tree. */
const ZOOM_CONTAINER: Array<[string, string]> = [
  ['the zoomed split surface', '<div data-split-surface data-pane-zoom="1" class="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden relative"></div>'],
  ['the zoom stage', '<div class="pane-zoom-stage"></div>'],
];

/** The veil over the frame: click-to-exit, out of the tab order, and carrying
 *  its own no-drag attributes so the top band is not a window drag handle. */
const ZOOM_SCRIM =
  '<div class="pane-zoom-scrim app-no-drag" data-testid="pane-zoom-scrim" data-tauri-drag-region="false" aria-hidden="true"></div>';

test('the zoom container is NOT an overlay: it must not freeze the pane it enlarges', () => {
  for (const [what, html] of ZOOM_CONTAINER) {
    expect(mount(html).matches(OVERLAY_SELECTOR), what).toBe(false);
  }
});

test('the zoom scrim is NOT an overlay either, role attributes included', () => {
  expect(mount(ZOOM_SCRIM).matches(OVERLAY_SELECTOR)).toBe(false);
});

// ── «Non so dove sto» non è «non mi copre nessuno» ──────────────────────────
// Il silenzio era il difetto: una pane senza rettangolo non si congelava mai, e
// un menu aperto sopra di lei finiva sotto la webview nativa senza che niente
// lo segnalasse. La decisione ora è esplicita e sbaglia dalla parte che si può
// guardare: nel dubbio si congela.

test('senza rettangolo e con un overlay aperto, la pane si congela lo stesso', () => {
  const menu: OverlayRect = { left: 0, top: 0, right: 80, bottom: 60 };
  expect(decideFreeze(null, [menu])).toBe(true);
});

test('senza rettangolo e senza overlay non si congela niente', () => {
  // La prudenza vale solo quando c'è davvero qualcosa da proteggere: fuori da
  // quel caso una pane senza rettangolo resta viva.
  expect(decideFreeze(null, [])).toBe(false);
});

test('col rettangolo, decide l\'intersezione e non altro', () => {
  const lontano: OverlayRect = { left: 0, top: 0, right: 80, bottom: 60 };
  const sopra: OverlayRect = { left: 120, top: 120, right: 280, bottom: 280 };
  expect(decideFreeze(slot, [lontano])).toBe(false);
  expect(decideFreeze(slot, [sopra])).toBe(true);
});

// ── Uno zero FERMO non è uno zero IN ARRIVO ─────────────────────────────────
// Il difetto che portava ⌘N sotto la webview: ogni modale entra con
// `command-palette-enter` (0.15s da `opacity: 0`) e il tracciatore misura il
// pannello nell'istante dell'inserimento, quando la sua opacity calcolata è
// ancora esattamente "0" — misurato in WebKit, il motore della WKWebView (vedi
// `scripts/check-occlusion.mjs`, che lo rimisura a ogni giro). Scartarlo lì
// significava non vederlo MAI più: le modifiche dentro il pannello non
// contengono un overlay e non fanno scattare un altro giro di misura.

describe('overlayPaints — chi può coprire una pane nativa', () => {
  const base = { hasRects: true, visibility: 'visible', opacity: '1', animating: false };

  test('un pannello che sta ENTRANDO conta, anche se la sua opacity è ancora 0', () => {
    expect(overlayPaints({ ...base, opacity: '0', animating: true })).toBe(true);
  });

  test('un elemento fermo a zero (una row action in attesa dell’hover) non conta', () => {
    // Il filtro serve ancora: qui non c'è niente da coprire, e congelare la pane
    // per ogni `opacity-0` in pagina la farebbe lampeggiare a ogni passaggio.
    expect(overlayPaints({ ...base, opacity: '0', animating: false })).toBe(false);
  });

  test('un frame dopo l’inizio l’animazione ha già alzato l’opacity, e conta', () => {
    expect(overlayPaints({ ...base, opacity: '0.033' })).toBe(true);
  });

  test('display:none non conta nemmeno mentre un’animazione gira', () => {
    // Nessun rettangolo = nessun pixel coperto: qui l'animazione non cambia nulla.
    expect(overlayPaints({ ...base, hasRects: false, animating: true })).toBe(false);
  });

  test('visibility:hidden non conta', () => {
    expect(overlayPaints({ ...base, visibility: 'hidden' })).toBe(false);
    expect(overlayPaints({ ...base, visibility: 'hidden', animating: true })).toBe(false);
  });

  test('un overlay normale conta', () => {
    expect(overlayPaints(base)).toBe(true);
  });
});

test('chi si iscrive riceve SUBITO lo stato corrente, non solo i cambiamenti', () => {
  // Una pane che monta — o che si ri-registra a un re-render — mentre un modale
  // è già aperto non riceverebbe nessuna notifica: non sta cambiando niente. E
  // una webview nativa che non sa di essere coperta ci resta sopra.
  const visti: OverlayRect[][] = [];
  const off = onOcclusionChange((rects) => { visti.push(rects); });
  expect(visti.length).toBe(1);
  expect(Array.isArray(visti[0])).toBe(true);
  off();
});

// ── I due punti in cui la pane decide FUORI dal giro delle notifiche ─────────
// Stesso schema di nativeBrowserOpen.test.ts: il pezzo di hook non è isolabile
// (vive dentro `useTauriBrowser`), quindi si presidia il sorgente. Perdere una
// di queste due chiamate riporta il difetto senza rompere nient'altro.

describe('useTauriBrowser rivaluta l’occlusione anche quando non cambia niente', () => {
  const src = readFileSync(new URL('../../hooks/useTauriBrowser.ts', import.meta.url), 'utf8');

  test('la pane che si APRE guarda subito se il suo posto è già coperto', () => {
    const applyOpened = src.slice(src.indexOf('const applyOpened'), src.indexOf('const attemptOpen'));
    expect(applyOpened).toContain('evaluateOcclusionRef.current()');
  });

  test('la pane che TORNA visibile fa la stessa domanda', () => {
    const visibility = src.slice(src.indexOf('void setNativeVisible(nativeWanted'), src.indexOf('// Create the native webview'));
    expect(visibility).toContain('evaluateOcclusionRef.current()');
  });
});

describe('a modal open while nobody can see the window (IDLE-08)', () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const names = ['document', 'window', 'MutationObserver', 'getComputedStyle', '__topicsWindowUnseen'] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(g, name));
  afterEach(() => {
    stopObserver();
    names.forEach((name, i) => {
      const was = before[i];
      if (was) Object.defineProperty(g, name, was);
      else delete g[name];
    });
  });

  test('still covers the native pane, and is measured again on the way back', async () => {
    const rect = { left: 10, top: 10, right: 60, bottom: 60, width: 50, height: 50 };
    const modal = { closest: () => null, getClientRects: () => [rect], getBoundingClientRect: () => rect };
    let open = [modal];
    let mutate: () => void = () => {};
    const heard = new Map<string, () => void>();
    const put = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
    put('document', { hidden: false, body: {}, querySelectorAll: () => open, addEventListener: () => {}, removeEventListener: () => {} });
    put('window', { setTimeout: (fn: () => void) => setTimeout(fn, 0), addEventListener: (name: string, fn: () => void) => heard.set(name, fn), removeEventListener: (name: string) => heard.delete(name) });
    put('getComputedStyle', () => ({ visibility: g.__topicsWindowUnseen === true ? 'hidden' : 'visible', opacity: '1' }));
    put('MutationObserver', class {
      constructor(callback: (records: unknown[]) => void) {
        mutate = () => callback([{ type: 'childList', addedNodes: [], removedNodes: [] }, { type: 'attributes', target: new (g.Element as new () => object)() }]);
      }
      observe() {}
      disconnect() {}
    });
    const hadElement = Object.getOwnPropertyDescriptor(g, 'Element');
    put('Element', class {});
    try {
      const settled = () => new Promise((done) => setTimeout(done, 5));
      startObserver();
      expect(currentOverlays()).toHaveLength(1);
      g.__topicsWindowUnseen = true;
      mutate();
      await settled();
      expect(currentOverlays()).toHaveLength(1);
      // Closed while the screen was locked: the way back sees it.
      open = [];
      g.__topicsWindowUnseen = false;
      heard.get('topics:window-unseen')?.();
      await settled();
      expect(currentOverlays()).toHaveLength(0);
    } finally {
      if (hadElement) Object.defineProperty(g, 'Element', hadElement);
      else delete g.Element;
    }
  });
});
