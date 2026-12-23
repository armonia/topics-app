import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useFindFocusThinking } from '../../state/chatFindFocus';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react';
import { useDisclosureToggle } from './transcriptDisclosure';
import { DisclosureBody } from './DisclosureBody';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { useT } from '../../hooks/useT';
import { scrollParent } from '../../hooks/useLoadOnReach';
import { applyReasoningTranslations, requestReasoningTranslation, useReasoningTranslationsVersion } from '../../state/reasoningTranslations';

interface Props {
  /** Raw thinking text. */
  content: string;
  /** Whether the thinking is still streaming — shows a subtle pulsing dot. */
  partial?: boolean;
  /** The message the reasoning belongs to, for the chat find bar. */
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
 * One inline reasoning row, the way a terminal agent shows it (THINK-07): the
 * reasoning is part of the transcript, OPEN while the model is thinking and
 * still open once the thinking is over, after the turn and after a reload.
 * It used to fold on its own as soon as the next block started, so what the
 * model thought was gone from the screen before anyone could read it.
 *
 * The body keeps ONE height cap in both states: live it follows the newest
 * line inside that window, settled it stays the same box. Nothing grows or
 * folds when the thinking ends, so the end of the turn moves nothing
 * (chat-turn-end-still). A press by the person closes it, and wins.
 *
 * When the model reasons in another language than the chat, the server sends
 * the sentences translated and they replace the original ones in the same
 * window, sentence by sentence. A small «Original» control, laid over the empty
 * end of the header row, switches back; it adds no height and takes no space
 * from the row, so the end of the turn still moves nothing.
 *
 * A settled block asks for its translation only while it is open AND near the
 * screen, never just for being mounted: settled rows are open by default, and
 * a long chat mounts dozens of them off screen. Asking for all of them at once
 * once held every connection of the webview for minutes. Closed, scrolled away
 * or unmounted, the row withdraws an ask that has not left yet.
 */
export function ReasoningRow({ content, partial, messageId }: Props) {
  const live = !!partial && content.length > 0;
  // null = nobody pressed: the row stays open, live and after.
  const [pressed, setPressed] = useState<boolean | null>(null);
  // The chat find bar landed on a word of this reasoning (CHAT-FIND-02): it
  // opens on that edge and stays open.
  const findSeq = useFindFocusThinking(messageId, content);
  const [seenFindSeq, setSeenFindSeq] = useState(0);
  if (findSeq !== 0 && findSeq !== seenFindSeq) {
    setSeenFindSeq(findSeq);
    setPressed(true);
  }
  const collapsed = pressed === null ? false : !pressed;
  const tr = useT();
  // Subscribes the row: it draws again whenever a sentence is translated.
  const translationsVersion = useReasoningTranslationsVersion();
  const [showOriginal, setShowOriginal] = useState(false);
  const translated = applyReasoningTranslations(content);
  const hasTranslation = translated.count > 0;
  const bodyRef = useRef<HTMLDivElement>(null);
  // The body is mounted only while open, so watching it covers "open" too.
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const attachBody = useCallback((el: HTMLDivElement | null) => {
    bodyRef.current = el;
    setBodyEl(el);
  }, []);
  const nearScreen = useNearScreen(bodyEl);
  // A settled block the person can see is translated on demand; the live one
  // is left in the original: nothing translates while the model is writing.
  useEffect(() => {
    if (collapsed || live || !content || !nearScreen) return;
    return requestReasoningTranslation(content);
  }, [collapsed, live, content, nearScreen]);
  // While live the body follows the newest line.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (live && pressed === null && el) el.scrollTop = el.scrollHeight;
  }, [content, live, pressed, translationsVersion]);
  const disclose = useDisclosureToggle();
  // A partial turn that has entered reasoning keeps its row (count 0) from the
  // start, so the row is already in its final place when the text arrives.
  if (!content && !partial) return null;
  const length = content.length;

  return (
    <div data-testid="reasoning-row" className="group/reasoningrow relative text-compact">
      <button
        type="button"
        onClick={(e) => { disclose(e.currentTarget); setPressed(collapsed); }}
        aria-expanded={!collapsed}
        className="group/reasoning w-full flex items-center gap-2 py-1 text-left text-app-text-secondary hover:text-app-text transition-colors"
      >
        <Brain size={13} className="text-purple-500 flex-shrink-0" />
        <span className="text-app-text">{tr('chat.reasoning.title')}</span>
        <span className="text-mini text-app-text-muted">{tr('chat.reasoning.chars', { n: length.toLocaleString() })}</span>
        {/* The chevron sits at the end of the row, on hover and focus only: no column
            reserved on the left, so the row starts flush with the text. */}
        {collapsed ? <ChevronRight size={12} aria-hidden="true" className="flex-shrink-0 text-app-text-muted opacity-0 transition-opacity group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100 coarse:opacity-100" /> : <ChevronDown size={12} aria-hidden="true" className="flex-shrink-0 text-app-text-muted opacity-0 transition-opacity group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100 coarse:opacity-100" />}
        {partial && (
          <SparkLoader className="ml-auto flex-shrink-0" activity="think" />
        )}
      </button>
      {hasTranslation && (
        // Laid over the end of the header row, which is empty there (the spinner
        // sits at the very end, so the control stops short of it): no space is
        // taken from the row and its height never changes.
        <button
          type="button"
          data-testid="reasoning-original-toggle"
          aria-pressed={showOriginal}
          title={showOriginal ? tr('reasoning.showTranslatedTitle') : tr('reasoning.showOriginalTitle')}
          onClick={() => setShowOriginal((v) => !v)}
          className="absolute right-7 top-1 text-mini text-app-text-muted opacity-0 transition-opacity hover:text-app-text hover:underline underline-offset-2 focus-visible:opacity-100 group-hover/reasoningrow:opacity-100 group-focus-within/reasoningrow:opacity-100 coarse:opacity-100"
        >
          {showOriginal ? tr('reasoning.showTranslated') : tr('reasoning.showOriginal')}
        </button>
      )}
      <DisclosureBody open={!collapsed} instantClose={pressed === null} className="ml-1.5 pb-1.5">
        {/* Prose, not code: the thinking is sentences, in the reading font,
            muted and set off by a rule on the left. */}
        <div
          ref={attachBody}
          data-testid="reasoning-body"
          data-translated={hasTranslation && !showOriginal ? 'true' : undefined}
          className="text-compact text-app-text-muted whitespace-pre-wrap break-words leading-relaxed border-l-2 border-app-border pl-3 overflow-auto max-h-96"
        >
          {/* Summarized thinking always ends in blank lines; under pre-wrap
              they would draw empty space below the last sentence. */}
          {(hasTranslation && !showOriginal ? translated.text : content).trimEnd()}
        </div>
      </DisclosureBody>
    </div>
  );
}
