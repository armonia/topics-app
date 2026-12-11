/**
 * THE NEXT TRACK STAYS QUIET.
 *
 * THE FAULT (11/12, found in review of #2571). Closing the topic browser window
 * paused what was playing once. Media that started afterwards in the parked
 * page (the next track of a playlist, a YouTube autoplay) played again from a
 * window nobody could see.
 *
 * WHAT THIS FILE ASSERTS. The REAL scripts sent to the page run against a small
 * DOM stand-in whose `play()` fires a capture-phase `play` event the way a
 * browser does: after `STOP_MEDIA_JS`, a second <audio> that starts is paused
 * at once, also inside a same-origin frame; after `RELEASE_MEDIA_JS` it plays.
 *
 * FALSIFICATION (seen red): drop the `play` listener from `STOP_MEDIA_JS` and
 * "a track that starts after the close is paused" fails on `paused === false`.
 *
 * @covers CHAT-BROWSER-04
 */
import { describe, test, expect } from 'bun:test';
import { RELEASE_MEDIA_JS, STOP_MEDIA_JS } from './paneMedia';

type Listener = (e: { target: unknown }) => void;

class FakeDocument {
  media: FakeMedia[] = [];
  frames: Array<{ contentDocument: FakeDocument | null }> = [];
  captures: Listener[] = [];
  querySelectorAll(sel: string): unknown[] {
    return sel === 'iframe' ? this.frames : this.media;
  }
  addEventListener(type: string, fn: Listener, capture?: boolean): void {
    if (type === 'play' && capture && !this.captures.includes(fn)) this.captures.push(fn);
  }
  removeEventListener(type: string, fn: Listener, capture?: boolean): void {
    if (type === 'play' && capture) this.captures = this.captures.filter((f) => f !== fn);
  }
  audio(): FakeMedia {
    const m = new FakeMedia(this);
    this.media.push(m);
    return m;
  }
}

class FakeMedia {
  paused = true;
  ended = false;
  constructor(private readonly doc: FakeDocument) {}
  play(): Promise<void> {
    this.paused = false;
    // A media element's `play` event reaches the document's capture listeners first.
    for (const fn of [...this.doc.captures]) fn({ target: this });
    return Promise.resolve();
  }
  pause(): void { this.paused = true; }
}

/** Runs a page script as the webview would, with its own `window` and `document`. */
function run(js: string, win: Record<string, unknown>, doc: FakeDocument): string {
  return new Function('window', 'document', `return ${js}`)(win, doc) as string;
}

describe('paneMedia: una finestra chiusa resta muta anche al brano dopo', () => {
  test('a track that starts after the close is paused', () => {
    const win: Record<string, unknown> = {};
    const doc = new FakeDocument();
    const first = doc.audio();
    void first.play();
    expect(run(STOP_MEDIA_JS, win, doc)).toBe('1');
    expect(first.paused).toBe(true);
    const next = doc.audio();
    void next.play();
    expect(next.paused).toBe(true);
  });

  test('a track starting in a same-origin frame is paused too', () => {
    const win: Record<string, unknown> = {};
    const doc = new FakeDocument();
    const frame = new FakeDocument();
    doc.frames.push({ contentDocument: frame });
    run(STOP_MEDIA_JS, win, doc);
    const inFrame = frame.audio();
    void inFrame.play();
    expect(inFrame.paused).toBe(true);
  });

  test('after the window reopens, a track plays again', () => {
    const win: Record<string, unknown> = {};
    const doc = new FakeDocument();
    const frame = new FakeDocument();
    doc.frames.push({ contentDocument: frame });
    run(STOP_MEDIA_JS, win, doc);
    expect(run(RELEASE_MEDIA_JS, win, doc)).toBe('1');
    expect(doc.captures).toHaveLength(0);
    expect(frame.captures).toHaveLength(0);
    const track = doc.audio();
    void track.play();
    expect(track.paused).toBe(false);
  });
});
