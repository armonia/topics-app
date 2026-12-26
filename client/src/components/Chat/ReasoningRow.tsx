import { useEffect, useState } from 'react';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { useT } from '../../hooks/useT';
import { scrollParent } from '../../hooks/useLoadOnReach';
import { applyReasoningTranslations, requestReasoningTranslation, useReasoningTranslationsVersion, useShowReasoningOriginal } from '../../state/reasoningTranslations';
import { useKeepReadingPlace } from './useKeepReadingPlace';

interface Props {
  /** Raw thinking text. */
  content: string;
  /** Whether the thinking is still streaming: shows the working glyph. */
  partial?: boolean;
  /** The message the reasoning belongs to, for the «Original» control of its menu. */
  messageId?: string;
}

/** How far past the visible part of the transcript an open block already asks for its translation. */
const TRANSLATE_AHEAD_PX = 200;

/**
 * Whether `el` is on screen or within {@link TRANSLATE_AHEAD_PX} of it, inside
 * the element that scrolls it (the observer's root, so the margin counts there:
 * against the window the scroller would clip it away). False with no element,
 * and where IntersectionObserver does not exist: nothing is asked blind.
 */
function useNearScreen(el: HTMLElement | null): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) setNear(entry.isIntersecting);
    }, { root: scrollParent(el), rootMargin: `${TRANSLATE_AHEAD_PX}px 0%` });
    io.observe(el);
    return () => {
      io.disconnect();
      setNear(false);
    };
  }, [el]);
  return near;
}

/**
 * The reasoning of a turn (THINK-07): plain muted text in the transcript, with
 * no header, icon, rule or height cap, so it does not read as a tool. It is
 * whole while the model thinks, after the turn and after a reload.
 *
 * The only sign of work in progress is a small glyph in a gutter that is
 * reserved live and settled alike, so the end of the thinking moves nothing
 * (chat-turn-end-still). The row is one line tall before the text arrives.
 *
 * When the model reasons in another language than the chat, the server sends
 * the sentences translated and they replace the original ones, sentence by
 * sentence. «Original», in the message menu, switches back
 * (`ReasoningOriginalButton`).
 *
 * A settled block asks for its translation only while it is near the screen,
 * never just for being mounted: a long chat mounts dozens of them off screen,
 * and asking for all of them at once once held every connection of the webview
 * for minutes. Scrolled away or unmounted, the row withdraws an ask that has
 * not left yet.
 */
export function ReasoningRow({ content, partial, messageId }: Props) {
  const live = !!partial && content.length > 0;
  const tr = useT();
  // Subscribes the row: it draws again whenever a sentence is translated.
  useReasoningTranslationsVersion();
  const showOriginal = useShowReasoningOriginal(messageId);
  const translated = applyReasoningTranslations(content);
  const hasTranslation = translated.count > 0;
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const nearScreen = useNearScreen(bodyEl);
  // A settled block the person can see is translated on demand; the live one
  // is left in the original: nothing translates while the model is writing.
  useEffect(() => {
    if (live || !content || !nearScreen) return;
    return requestReasoningTranslation(content);
  }, [live, content, nearScreen]);
  // Summarized thinking always ends in blank lines; under pre-wrap they would
  // draw empty space below the last sentence.
  const shown = (hasTranslation && !showOriginal ? translated.text : content).trimEnd();
  useKeepReadingPlace(bodyEl, content, shown);
  // A partial turn that has entered reasoning keeps its row from the start, so
  // the row is already in its final place when the text arrives.
  if (!content && !partial) return null;

  return (
    <div data-testid="reasoning-row" role="group" aria-label={tr('chat.reasoning.title')} className="relative min-h-5 py-1.5 pr-6">
      <div
        ref={setBodyEl}
        data-testid="reasoning-body"
        data-translated={hasTranslation && !showOriginal ? 'true' : undefined}
        className="text-prose leading-relaxed text-app-text-muted whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
      >
        {shown}
      </div>
      {partial && <SparkLoader className="absolute bottom-1.5 right-0" activity="think" />}
    </div>
  );
}
