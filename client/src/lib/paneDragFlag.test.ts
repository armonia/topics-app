import { describe, expect, it } from 'bun:test';
import { isPaneTabDrag, PANE_DRAG_ATTR, trackDragOutside, type DragOutside } from './paneDragFlag';
import { DND_TYPES, paneTabScopeType } from './dndTypes';

/**
 * Quali gesti bucano gli iframe.
 *
 * Rendere gli iframe trasparenti ai puntatori è ciò che fa funzionare «lascio
 * un browser sopra un altro browser», ma è anche una pane browser che per
 * qualche istante non si può cliccare: va acceso per il gesto che ne ha
 * bisogno, e SOLO per quello. Una trascinata di file dal Finder o una riga
 * della sidebar non atterrano mai dentro il corpo di una pane, quindi qui non
 * devono entrare.
 *
 * @covers LAYOUT-02
 */
describe('isPaneTabDrag', () => {
  it('la trascinata di una TAB accende (tipo + gruppo, come li scrive PaneTabBar)', () => {
    expect(isPaneTabDrag([
      DND_TYPES.PANE_TAB,
      DND_TYPES.PANE_TAB_GROUP,
      DND_TYPES.PANEL_ID,
      paneTabScopeType('main'),
    ])).toBe(true);
  });

  it('un file dal Finder non accende', () => {
    expect(isPaneTabDrag(['Files', 'text/uri-list'])).toBe(false);
  });

  it('una riga della sidebar (solo PANEL_ID) non accende', () => {
    expect(isPaneTabDrag([DND_TYPES.PANEL_ID])).toBe(false);
  });

  it('PANE_TAB senza il gruppo non basta: è la mezza trascinata di una barra senza gruppo', () => {
    expect(isPaneTabDrag([DND_TYPES.PANE_TAB])).toBe(false);
  });

  it('senza types (dataTransfer assente) non accende', () => {
    expect(isPaneTabDrag(undefined)).toBe(false);
  });
});

describe('PANE_DRAG_ATTR', () => {
  it('è lo stesso attributo su cui si aggancia la regola CSS', () => {
    // Se questo cambia senza toccare `index.css`, il flag si accende e non
    // succede niente: il gesto tornerebbe morto in silenzio.
    expect(PANE_DRAG_ATTR).toBe('data-pane-drag');
  });
});

/** @covers WINDOW-01 */
describe('trackDragOutside', () => {
  const start = () => {
    const said: DragOutside[] = [];
    // What the document shows: only the changes.
    const track = trackDragOutside((out) => { if (out !== (said.at(-1) ?? null)) said.push(out); }, (at) => at === 'row');
    return { said, track };
  };

  it('going from one element to the next is not leaving', () => {
    const { said, track } = start();
    track.enter('grid');
    track.over('pane');
    track.enter('pane');
    track.leave('grid');
    track.over('pane');
    expect(said).toEqual([]);
  });

  it('leaving the last element entered is leaving the page, and coming back undoes it', () => {
    const { said, track } = start();
    track.enter('grid');
    track.enter('pane');
    track.leave('grid');
    track.leave('pane');
    expect(said).toEqual(['window']);
    track.enter('pane');
    expect(said).toEqual(['window', null]);
  });

  it('on the column the panes promise nothing, and from there one can still go out', () => {
    const { said, track } = start();
    track.enter('grid');
    track.enter('row');
    track.leave('grid');
    track.over('row');
    track.leave('row');
    track.enter('pane');
    expect(said).toEqual(['column', 'window', null]);
  });

  it('the shell can say it first, and the end of the drag clears it', () => {
    const { said, track } = start();
    track.enter('grid');
    track.away();
    track.leave('grid');
    track.end();
    expect(said).toEqual(['window', null]);
  });
});
