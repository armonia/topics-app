/**
 * @covers GESTURE-05
 */
import { describe, test, expect } from 'bun:test';
import { computeMenuPosition, naturalHeight, placeAtPoint, placePanel } from './popoverPosition';

// Fixed viewport so the math is deterministic without a DOM.
const vp = { viewportWidth: 1000, viewportHeight: 800 };

test('opens below-left, gapped, when it fits', () => {
  const r = computeMenuPosition({ top: 100, bottom: 120, left: 200, right: 260 }, { width: 150, height: 200 }, vp);
  expect(r.placement).toBe('below');
  expect(r.top).toBe(124); // anchor.bottom + gap(4)
  expect(r.left).toBe(200); // anchor.left
});

test('flips above when there is no room below', () => {
  const r = computeMenuPosition({ top: 700, bottom: 760, left: 200, right: 260 }, { width: 150, height: 200 }, vp);
  expect(r.placement).toBe('above');
  expect(r.top).toBe(496); // anchor.top - height - gap = 700 - 200 - 4
});

test('clamps against the right viewport edge', () => {
  const r = computeMenuPosition({ top: 100, bottom: 120, left: 950, right: 990 }, { width: 150, height: 100 }, vp);
  expect(r.left).toBe(842); // vw - width - margin = 1000 - 150 - 8
});

test('align=right pins the menu right edge to the trigger', () => {
  const r = computeMenuPosition({ top: 100, bottom: 120, left: 500, right: 600 }, { width: 150, height: 100 }, { ...vp, align: 'right' });
  expect(r.left).toBe(450); // anchor.right - width = 600 - 150
});

test('align=right near the left edge clamps to the left margin', () => {
  const r = computeMenuPosition({ top: 100, bottom: 120, left: 4, right: 40 }, { width: 150, height: 100 }, { ...vp, align: 'right' });
  expect(r.left).toBe(8); // right-aligned would be -110 → clamp to margin
});

test('a menu wider than the viewport pins to the left margin', () => {
  const r = computeMenuPosition({ top: 100, bottom: 120, left: 50, right: 90 }, { width: 2000, height: 100 }, vp);
  expect(r.left).toBe(8);
});

describe('il tetto d\'altezza', () => {
  // La meta' che mancava, e senza la quale il flip non basta: con poco spazio
  // da entrambi i lati, ribaltare sceglie il lato meno peggio e taglia lo
  // stesso. Il difetto vero: le tendine dei rami ricavavano il tetto dallo
  // spazio SOTTO il bottone, e con le sezioni della barra collassate sotto ne
  // restavano 33px — cioe' 21 di tetto contro un'intestazione di lista da
  // 24,5: ZERO righe visibili.
  test('sotto il trigger c\'e posto: il tetto e lo spazio che resta', () => {
    const p = computeMenuPosition({ top: 100, right: 200, bottom: 130, left: 100 }, { width: 200, height: 300 }, vp);
    expect(p.placement).toBe('below');
    // 800 - 8 (margine) - (130 + 4) = 658
    expect(p.maxHeight).toBe(658);
  });

  test('il menu non scende MAI sotto il minimo, per stretto che sia lo spazio', () => {
    // Il trigger e' a 33px dal fondo: sotto ci sono 21px. Prima era il tetto;
    // ora e' il pavimento a decidere, e il menu scorre.
    const p = computeMenuPosition({ top: 737, right: 200, bottom: 767, left: 100 }, { width: 200, height: 300 }, vp);
    expect(p.maxHeight).toBeGreaterThanOrEqual(160);
  });

  test('il minimo e un PAVIMENTO, non un tetto: sopra, vince lo spazio vero', () => {
    // Con 725px liberi sopra, `minHeight: 240` non deve rimpicciolire niente.
    const largo = computeMenuPosition(
      { top: 737, right: 200, bottom: 767, left: 100 },
      { width: 200, height: 300 },
      { ...vp, minHeight: 240 },
    );
    expect(largo.maxHeight).toBe(725);

    // In una finestra bassa lo spazio vero e' meno del minimo: li' il pavimento
    // si vede, e il menu scorre invece di ridursi a una fessura.
    const stretto = computeMenuPosition(
      { top: 130, right: 200, bottom: 160, left: 100 },
      { width: 200, height: 300 },
      { viewportWidth: 1000, viewportHeight: 300, minHeight: 240 },
    );
    expect(stretto.maxHeight).toBe(240);
  });

  test('il tetto non supera mai la finestra meno i due margini', () => {
    const p = computeMenuPosition({ top: 0, right: 200, bottom: 0, left: 100 }, { width: 200, height: 50 }, vp);
    expect(p.maxHeight).toBeLessThanOrEqual(800 - 16);
  });

  test('ribaltando, il tetto e quello del lato SCELTO', () => {
    // Poco sotto (100px) e molto sopra (600): ribalta, e il tetto e' quello
    // sopra, non quello sotto.
    const p = computeMenuPosition({ top: 692, right: 200, bottom: 700, left: 100 }, { width: 200, height: 300 }, vp);
    expect(p.placement).toBe('above');
    expect(p.maxHeight).toBeGreaterThan(300);
  });
});

describe('side=right, the submenu placement', () => {
  // A submenu sits BESIDE its row, not under it: the top edges align and the
  // horizontal flip is the one that matters. Nothing here changes the default
  // side, which the tests above keep pinned.
  const row = { top: 300, bottom: 330, left: 200, right: 400 };

  test('opens to the right of the row, top edges aligned, when there is room', () => {
    const p = computeMenuPosition(row, { width: 180, height: 200 }, { ...vp, side: 'right' });
    expect(p.left).toBe(404); // row.right + gap(4)
    expect(p.top).toBe(300); // row.top, untouched
    expect(p.placement).toBe('below');
    // Room from the top down to the bottom margin: 800 - 8 - 300
    expect(p.maxHeight).toBe(492);
  });

  test('flips to the left edge of the row against the right viewport edge', () => {
    const nearEdge = { top: 300, bottom: 330, left: 700, right: 900 };
    const p = computeMenuPosition(nearEdge, { width: 180, height: 200 }, { ...vp, side: 'right' });
    expect(p.left).toBe(516); // row.left - width - gap = 700 - 180 - 4
    expect(p.top).toBe(300);
  });

  test('when neither side fits it takes the roomier one, clamped inside the viewport', () => {
    // 100 to the left, 96 to the right (1000 - 8 - 896): left wins, clamped to the margin.
    const wide = { top: 300, bottom: 330, left: 112, right: 892 };
    const p = computeMenuPosition(wide, { width: 300, height: 200 }, { ...vp, side: 'right' });
    expect(p.left).toBe(8);
  });

  test('near the bottom edge the top is pushed up just enough, and says so', () => {
    const low = { top: 700, bottom: 730, left: 200, right: 400 };
    const p = computeMenuPosition(low, { width: 180, height: 200 }, { ...vp, side: 'right' });
    expect(p.top).toBe(592); // vh - margin - height = 800 - 8 - 200
    expect(p.left).toBe(404); // the horizontal rule is unchanged by the push
    expect(p.placement).toBe('above');
    expect(p.maxHeight).toBe(200);
  });

  test('a level taller than the viewport pins to the top margin and scrolls', () => {
    const p = computeMenuPosition(row, { width: 180, height: 2000 }, { ...vp, side: 'right' });
    expect(p.top).toBe(8);
    expect(p.maxHeight).toBe(800 - 16);
  });

  test('the height floor holds beside the row too', () => {
    const p = computeMenuPosition(row, { width: 180, height: 200 }, { viewportWidth: 1000, viewportHeight: 320, side: 'right' });
    expect(p.maxHeight).toBeGreaterThanOrEqual(160);
  });

  test('align is a bottom-side concept and does not move a side placement', () => {
    const a = computeMenuPosition(row, { width: 180, height: 200 }, { ...vp, side: 'right', align: 'left' });
    const b = computeMenuPosition(row, { width: 180, height: 200 }, { ...vp, side: 'right', align: 'right' });
    expect(a).toEqual(b);
  });
});

describe('placeAtPoint (context menu at the pointer)', () => {
  const size = { width: 200, height: 300 };
  test('opens right of and below the point when it fits', () => {
    expect(placeAtPoint({ x: 100, y: 100 }, size, vp)).toEqual({ left: 100, top: 100 });
  });
  test('flips to the left of the point near the right edge instead of sliding under it', () => {
    // 900 + 200 + 8 > 1000: the menu ends at the pointer, it does not cover it.
    expect(placeAtPoint({ x: 900, y: 100 }, size, vp).left).toBe(700);
  });
  test('flips above the point near the bottom edge', () => {
    expect(placeAtPoint({ x: 100, y: 700 }, size, vp).top).toBe(400);
  });
  test('flips on both axes in the bottom-right corner', () => {
    expect(placeAtPoint({ x: 990, y: 790 }, size, vp)).toEqual({ left: 790, top: 490 });
  });
  test('slides up by what is missing when the other side does not hold it either', () => {
    // 150px from the top, 300px tall, 400px of window: 58px are missing below
    // and above there are only 150. It ends on the bottom margin, not at y=8.
    expect(placeAtPoint({ x: 100, y: 150 }, size, { ...vp, viewportHeight: 400 }).top).toBe(92);
  });
  test('a project menu 10px too tall for the room below rises 10px, not to the top', () => {
    const at = { x: 40, y: 232 };
    const win = { viewportWidth: 1440, viewportHeight: 900 };
    expect(placeAtPoint(at, { width: 320, height: 660 }, win).top).toBe(232);
    expect(placeAtPoint(at, { width: 320, height: 670 }, win).top).toBe(222);
  });
  test('the same on the other axis: a phone has no room on either side', () => {
    expect(placeAtPoint({ x: 100, y: 100 }, { width: 320, height: 300 }, { viewportWidth: 375, viewportHeight: 812 }).left).toBe(47);
  });
  test('a menu taller than the viewport sits on the margin', () => {
    expect(placeAtPoint({ x: 100, y: 50 }, { width: 200, height: 900 }, vp).top).toBe(8);
  });
});

// Revision 2026-10-04 §4.2, AC-10: when the panel fits on neither side, its
// placement, its top and its ceiling all come from the SAME side, the roomier
// one. Before, `top` went above while `maxHeight` came from the space below:
// a composer in the middle of an empty chat opened a panel over its own chip.
describe('fits on neither side: one side for placement, top and ceiling (AC-10)', () => {
  const vp768 = { viewportWidth: 1024, viewportHeight: 768 };

  test('more room below: opens below, sized for below', () => {
    // 300 above, 416 below, a 600 px panel.
    const p = computeMenuPosition({ top: 312, bottom: 340, left: 100, right: 300 }, { width: 400, height: 600 }, vp768);
    expect(p.placement).toBe('below');
    expect(p.top).toBe(344);
    expect(p.maxHeight).toBe(768 - 8 - 344);
  });

  test('more room above: opens above, sized for above, and never covers the trigger', () => {
    // The chip at y=420 of 1024x768: 408 above, 320 below.
    const p = computeMenuPosition({ top: 420, bottom: 448, left: 100, right: 300 }, { width: 400, height: 600 }, vp768);
    expect(p.placement).toBe('above');
    expect(p.maxHeight).toBe(420 - 4 - 8);
    expect(p.top + Math.min(600, p.maxHeight)).toBeLessThanOrEqual(420);
  });
});

describe("side 'top': the dropdown of a control at the foot of its pane", () => {
  const at = (top: number) => ({ top, bottom: top + 28, left: 100, right: 180, width: 80, height: 28 });
  const view = { side: 'top', viewportWidth: 1440, viewportHeight: 900 } as const;

  test('opens above although there is room below', () => {
    expect(computeMenuPosition(at(480), { width: 320, height: 200 }, view)).toMatchObject({ placement: 'above', top: 276 });
  });

  test('taller than the room above, it stays above and the room is its ceiling', () => {
    expect(computeMenuPosition(at(404), { width: 359, height: 450 }, view)).toMatchObject({ placement: 'above', top: 8, maxHeight: 392 });
  });

  test('with no usable height above it opens below', () => {
    expect(computeMenuPosition(at(60), { width: 320, height: 200 }, view).placement).toBe('below');
  });
});

describe('placePanel, a panel taller than the room on both sides', () => {
  // The composer's «+» on an iPad lying down, the page scrolled and not yet
  // laid out again: the button at 261-305, the keyboard's edge at 312, a menu of seven rows (336 px).
  const plus = { top: 261, bottom: 305, left: 323, right: 367 };
  const menu = { width: 240, height: 336 };
  const keyboardUp = { viewportWidth: 1180, viewportHeight: 312, cuts: true };

  test('above, it is cut to the room there and ends on its button, never under the keyboard', () => {
    const p = placePanel(plus, menu, keyboardUp);
    const bottom = p.top + Math.min(menu.height, p.maxHeight ?? Infinity);
    expect(bottom).toBe(plus.top - 4);
    expect(p.top).toBe(8);
  });

  test('in the room an iPad really leaves, 142 px, it still does not cover its button', () => {
    const p = placePanel({ ...plus, top: 154, bottom: 198 }, menu, keyboardUp);
    expect(p).toEqual({ top: 8, left: 323, maxHeight: 142 });
  });

  test('with room it is placed like any menu, uncut', () => {
    const vpDown = { viewportWidth: 1180, viewportHeight: 734 };
    const at = { top: 365, bottom: 409, left: 323, right: 367 };
    expect(placePanel(at, menu, vpDown)).toEqual({ top: 25, left: 323, maxHeight: null });
  });

  test('with no keyboard it is never cut: it slides, and its own scroll and foot stay as it drew them', () => {
    const p = placePanel({ top: 500, bottom: 530, left: 10, right: 50 }, { width: 200, height: 630 }, vp);
    expect(p).toEqual({ top: 8, left: 10, maxHeight: null });
  });

  test('a list that gives up height hangs under its button, cut to the room there', () => {
    const short = { viewportWidth: 1280, viewportHeight: 560 };
    const button = { top: 260, bottom: 280, left: 100, right: 220 };
    const branches = { width: 240, height: 320 };
    expect(placePanel(button, branches, { ...short, cuts: true })).toEqual({ top: 284, left: 100, maxHeight: 268 });
    // Without, it slides up over the button.
    expect(placePanel(button, branches, short)).toEqual({ top: 232, left: 100, maxHeight: null });
  });

  test('with less than two rows on either side it keeps them, and slides by what is missing', () => {
    const p = placePanel({ top: 60, bottom: 104, left: 10, right: 50 }, menu, { viewportWidth: 400, viewportHeight: 180, cuts: true });
    expect(p).toEqual({ top: 76, left: 10, maxHeight: 96 });
  });

  test('below, it slides up into the window and keeps its height', () => {
    const p = placePanel({ top: 300, bottom: 330, left: 10, right: 50 }, { width: 200, height: 500 }, vp);
    expect(p).toEqual({ top: 292, left: 10, maxHeight: null });
  });
});

describe('naturalHeight, a cut panel measured again at every redraw', () => {
  /** Draw, measure, place, as the resize observer does: the cuts it goes through, for a panel `full` px tall. */
  const redraws = (full: number, room: number, o: { list: boolean; cut?: number | null; whole?: number }): Array<number | null> => {
    let cut = o.cut ?? null;
    const whole = { height: o.whole ?? 0, max: Infinity };
    return Array.from({ length: 12 }, () => {
      const height = cut === null ? full : Math.min(full, cut);
      if (cut === null) whole.height = height;
      const natural = naturalHeight({ height, scroll: Math.round(o.list ? height : full) }, cut, whole);
      cut = natural > room ? room : null;
      return cut;
    });
  };

  test('a list inside that gives way does not make it swing between cut and whole', () => {
    expect(new Set(redraws(356, 142, { list: true }))).toEqual(new Set([142]));
  });

  test('nor does a height with a fraction just over the room', () => {
    expect(new Set(redraws(142.4, 142, { list: false }))).toEqual(new Set([142]));
  });

  test('with the room back it is whole again, and stays so', () => {
    expect(new Set(redraws(356, 600, { list: true, cut: 142, whole: 356 }))).toEqual(new Set([null]));
  });

  test('a content that got shorter than the cut takes it off', () => {
    expect(new Set(redraws(90, 142, { list: true, cut: 142, whole: 356 }))).toEqual(new Set([null]));
  });

  test('a panel with a ceiling of its own is never asked for more than that', () => {
    expect(naturalHeight({ height: 142, scroll: 1000 }, 142, { height: 400, max: 400 })).toBe(400);
  });
});
