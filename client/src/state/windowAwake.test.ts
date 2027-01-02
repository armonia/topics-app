/**
 * @covers RUNTIME-11
 * @covers IDLE-08
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isWindowAwake, isWindowFocused } from './windowAwake';
import { syncAnimationPause } from '../hooks/useAnimationPause';
import { liveBrowserViews, markBrowserViewDead, markBrowserViewLive, markBrowserViewUnattended } from '../lib/shell/nativeBrowserRoster';

/**
 * `isWindowAwake` decide se poll, rAF e observer di mezza app girano o dormono.
 * Se sbaglia in un verso si brucia CPU per un'immagine che nessuno guarda; se
 * sbaglia nell'altro l'app si ferma mentre la stai usando. Vale i sei test che
 * costa.
 */

const real = {
  document: (globalThis as { document?: unknown }).document,
};

function stubDocument(over: { hidden?: boolean; hasFocus?: unknown }): void {
  (globalThis as { document?: unknown }).document = {
    hidden: over.hidden ?? false,
    ...(('hasFocus' in over) ? { hasFocus: over.hasFocus } : {}),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

beforeEach(() => {
  stubDocument({ hidden: false, hasFocus: () => true });
});

afterEach(() => {
  if (real.document === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = real.document;
});

describe('isWindowAwake', () => {
  test('finestra visibile e a fuoco: sveglia', () => {
    expect(isWindowAwake()).toBe(true);
  });

  test('documento nascosto: dorme', () => {
    stubDocument({ hidden: true, hasFocus: () => true });
    expect(isWindowAwake()).toBe(false);
  });

  test("visibile ma DIETRO un'altra app: dorme", () => {
    // È il caso che `document.hidden` da solo non vede, e per cui esiste questo
    // modulo: la finestra è sullo schermo, ma davanti c'è un'altra app.
    stubDocument({ hidden: false, hasFocus: () => false });
    expect(isWindowAwake()).toBe(false);
  });

  test('senza `hasFocus` fallisce APERTO', () => {
    // Embedder vecchi e doppioni nei test. Un poll che smette di girare in
    // silenzio è peggio di uno che gira di troppo: il primo è un bug che nessuno
    // vede, il secondo è una riga in un profilo.
    stubDocument({ hidden: false });
    expect(isWindowAwake()).toBe(true);
  });

  test('senza `document` (SSR, worker) fallisce APERTO', () => {
    delete (globalThis as { document?: unknown }).document;
    expect(isWindowAwake()).toBe(true);
  });

  test("con una webview FIGLIA viva, hasFocus()=false non conta piu'", () => {
    // Un click dentro una pane browser nativa rende key la figlia: il documento
    // ospite legge false ESATTAMENTE mentre l'utente sta usando l'app. Senza
    // questo ramo, tutti i terminali visibili precipitavano da 15 Hz a 4.
    stubDocument({ hidden: false, hasFocus: () => false });
    expect(isWindowAwake()).toBe(false);
    markBrowserViewLive('pane-browser-1');
    try {
      expect(isWindowAwake()).toBe(true);
    } finally {
      markBrowserViewDead('pane-browser-1');
    }
    expect(isWindowAwake()).toBe(false);
  });

  test('a page an agent keeps off screen does not wake the window, a mounted one does', () => {
    stubDocument({ hidden: false, hasFocus: () => false });
    markBrowserViewLive('agent-page');
    markBrowserViewUnattended('agent-page', true);
    try {
      expect(isWindowAwake()).toBe(false);
      // Still claimed, or the shell would close it.
      expect(liveBrowserViews().has('agent-page')).toBe(true);
      markBrowserViewUnattended('agent-page', false);
      expect(isWindowAwake()).toBe(true);
    } finally {
      markBrowserViewDead('agent-page');
    }
  });

  test('una figlia viva NON sovrascrive il documento nascosto', () => {
    // Nascosto resta il segnale forte: minimizzata o in un altro Spazio, non la
    // guarda nessuno per davvero, figlie o no.
    stubDocument({ hidden: true, hasFocus: () => false });
    markBrowserViewLive('pane-browser-2');
    try {
      expect(isWindowAwake()).toBe(false);
    } finally {
      markBrowserViewDead('pane-browser-2');
    }
  });

  test('nascosto vince su a-fuoco', () => {
    // Combinazione contraddittoria, possibile durante una transizione: nascosto
    // è il segnale più forte.
    stubDocument({ hidden: true, hasFocus: () => true });
    expect(isWindowAwake()).toBe(false);
  });
});

describe('isWindowFocused: is the person looking at this window (ATTN-06)', () => {
  test('shown and focused: looking', () => {
    expect(isWindowFocused()).toBe(true);
  });

  test('hidden: not looking', () => {
    stubDocument({ hidden: true, hasFocus: () => true });
    expect(isWindowFocused()).toBe(false);
  });

  test('behind another app WITH a live native browser view: not looking, whatever the polls do', () => {
    // Review 2 of notifications-redesign, surfaces B2: the chat in front was
    // born seen in a window nobody looked at (no banner, no push, no Dock).
    stubDocument({ hidden: false, hasFocus: () => false });
    markBrowserViewLive('pane-browser-behind');
    try {
      expect(isWindowAwake()).toBe(true);
      expect(isWindowFocused()).toBe(false);
    } finally {
      markBrowserViewDead('pane-browser-behind');
    }
  });
});

describe('a window the shell says nobody can see (IDLE-08)', () => {
  afterEach(() => {
    delete (globalThis as { __topicsWindowUnseen?: boolean }).__topicsWindowUnseen;
  });

  test('is neither awake nor looked at, though WebKit still calls it visible and focused', () => {
    (globalThis as { __topicsWindowUnseen?: boolean }).__topicsWindowUnseen = true;
    expect(isWindowAwake()).toBe(false);
    expect(isWindowFocused()).toBe(false);
    const toggled: Record<string, boolean | undefined> = {};
    syncAnimationPause({ classList: { toggle: (name: string, on?: boolean) => (toggled[name] = on) as boolean } });
    expect(toggled['window-unseen']).toBe(true);
    (globalThis as { __topicsWindowUnseen?: boolean }).__topicsWindowUnseen = false;
    expect(isWindowAwake()).toBe(true);
  });
});
