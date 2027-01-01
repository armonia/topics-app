/**
 * THE SOUND OF A MIRROR. A page of the server is silent where it runs (its
 * Chromium starts with `--mute-audio`), but the mirror a phone or a tablet draws
 * rebuilds its `<audio>` and `<video>`, and rrweb plays them HERE when the page
 * plays them there. The mirror runs no scripts, so those elements are all the
 * sound it can make: no Web Audio, no frame of another origin.
 *
 * `play` is replaced in the mirror's own window, before rrweb rebuilds the page
 * in it: a listener would hear of the sound once it had started.
 */
import { isPageMuted, noteMirrorShows, notePagePlace, reportPageSound, subscribePageAudio } from '../state/pageAudio';

export interface MirrorAudio {
  /** Take hold of the mirror's window and of the frames rebuilt inside it. */
  cover(win: Window | null | undefined): void;
  /** The address of the document about to be rebuilt, told before it can play:
   *  an agent that went to another site is muted again. */
  at(url: string): void;
  /** That document is in place. */
  shown(): void;
  stop(): void;
}

type MediaWindow = Window & { HTMLMediaElement: typeof HTMLMediaElement };

export function holdMirrorAudio(contextId: string): MirrorAudio {
  const covered = new WeakSet<Window>();
  /** Muted by this module and not by the page: they are the page's sound. */
  const held = new Set<HTMLMediaElement>();
  const playing = new Set<HTMLMediaElement>();
  const listening = new AbortController();
  let tried = false;
  let address = '';

  const report = () => {
    for (const el of [...playing]) if (!el.isConnected || el.paused) playing.delete(el);
    const audible = playing.size > 0;
    tried = isPageMuted(contextId) && (tried || audible);
    reportPageSound(contextId, { playing: audible, tried });
  };

  /** Before it makes a sound, and whenever something changes its `muted`. */
  const settle = (el: HTMLMediaElement) => {
    const muted = isPageMuted(contextId);
    if (muted && !el.muted) {
      held.add(el);
      el.muted = true;
    } else if (!muted && held.delete(el)) {
      el.muted = false;
    }
  };

  const onChange = (el: HTMLMediaElement) => {
    settle(el);
    if (!el.paused && el.volume > 0 && (!el.muted || held.has(el))) playing.add(el);
    else playing.delete(el);
    report();
  };
  const onEvent = (e: Event) => onChange(e.target as HTMLMediaElement);

  const cover = (win: Window | null | undefined) => {
    try {
      const doc = win?.document;
      if (!win || !doc) return;
      if (!covered.has(win)) {
        covered.add(win);
        const proto = (win as MediaWindow).HTMLMediaElement.prototype;
        const play = proto.play;
        proto.play = function playHeld(this: HTMLMediaElement) {
          settle(this);
          const started = play.call(this);
          started.then(() => onChange(this), () => {});
          return started;
        };
      }
      // Every time: rrweb reopens the document to rebuild it, which drops them.
      for (const name of ['pause', 'ended', 'emptied', 'volumechange']) {
        win.addEventListener(name, onEvent, { capture: true, signal: listening.signal });
      }
      for (const frame of doc.querySelectorAll('iframe')) cover(frame.contentWindow);
    } catch { /* a frame this document may not read is not rebuilt either */ }
  };

  // The playing ones too: muted again, they are not among those held.
  const unsubscribe = subscribePageAudio(() => { for (const el of new Set([...held, ...playing])) settle(el); });
  report();

  return {
    cover,
    at: (url) => {
      address = url;
      notePagePlace(contextId, url);
    },
    shown: () => { if (address) noteMirrorShows(contextId, address); },
    stop: () => {
      listening.abort();
      unsubscribe();
      reportPageSound(contextId, null);
    },
  };
}
