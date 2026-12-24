/**
 * The new tab before its code is here (NEWTAB-ARC-01).
 *
 * The page and the panel around it travel in two chunks, asked for once the app
 * has drawn. A tab opened before they land used to be a spinner, and every
 * letter typed in it was lost. Here the field is already the real one, a
 * textarea: writing, correcting, pasting and input methods work as in the page,
 * which a recorder of keys would not give. When the code lands the page takes
 * its place in one synchronous commit, with the text, the caret, the pictures
 * and the Enter already pressed.
 */
import { flushSync } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { warm, warmed } from '../../lib/lazyWarm';
import { loadedNewTabPage, loadNewTabPage } from '../../lib/newTabChunk';
import { isEditable, keepText, keptProject, keptText, leaveForPage, picturesOf, type WaitedInput } from '../../lib/newTabDraft';
import type { NewTabSeat } from '../../lib/newTabLaunch';
import { isComposingKey } from '../../lib/isComposingKey';
import { familyLabelForPath } from '../../lib/boardProjectsStore';
import { loadBrowser } from '../../state/pane/panePreload';
import { useT } from '../../hooks/useT';
import { NewTabFrame, NewTabProjectButton, useFieldHeight } from './NewTabFrame';

interface WaitingProps {
  load: () => Promise<unknown>;
  seat?: NewTabSeat;
  projectPath?: string;
  active: boolean;
  onReady: () => void;
}

/** `children` once their code is here, the field until then. It never goes
 *  back, or a panel already mounted would be taken away. */
export function NewTabGate({ isReady, blank = true, children, ...waiting }: Omit<WaitingProps, 'onReady'> & {
  isReady: () => boolean;
  /** `false`: the tab has somewhere to go, there is no field to wait with. */
  blank?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => !blank || isReady());
  if (!blank && !open) setOpen(true);
  return open || !blank ? children : <NewTabWaiting {...waiting} onReady={() => setOpen(true)} />;
}

/** For the gate in front of the whole browser panel. */
export const blankPanelReady = (): boolean => !!warmed(loadBrowser) && !!loadedNewTabPage();
export const loadBlankPanel = (): Promise<unknown> => Promise.all([warm(loadBrowser), loadNewTabPage()]);

function NewTabWaiting({ load, seat, projectPath, active, onReady }: WaitingProps) {
  const tr = useT();
  const seatId = seat?.paneId;
  const [text, setText] = useState(() => keptText(seatId));
  const [entered, setEntered] = useState<WaitedInput['enter']>();
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pictures = useRef<File[]>([]);
  const composing = useRef(false);
  const landed = useRef(false);
  const asked = useRef(false);
  useFieldHeight(fieldRef, rootRef, text);

  const focus = () => fieldRef.current?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    if (!active || (asked.current && isEditable(document.activeElement))) return;
    asked.current = true;
    focus();
  }, [active]);

  const handOver = () => {
    const el = fieldRef.current;
    // An input method owns the text it is composing: taking the field away now
    // would cut the word in half. The end of the composition calls again.
    if (!landed.current || composing.current || !el) return;
    leaveForPage(seatId, {
      text: el.value, start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, scroll: el.scrollTop,
      elsewhere: active && document.activeElement !== el && isEditable(document.activeElement),
      enter: entered, pictures: pictures.current,
    });
    // Synchronous, so no key can fall between the reading above and the page.
    flushSync(onReady);
  };
  const latest = useRef(handOver);
  useLayoutEffect(() => { latest.current = handOver; });

  useEffect(() => {
    let gone = false;
    load().then(
      () => { if (!gone) { landed.current = true; latest.current(); } },
      // The page's own boundary says it and offers to load again; the text is kept.
      () => { if (!gone) onReady(); },
    );
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one request per mount
  }, []);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(e)) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      // The first one counts: the page has one thing to start.
      setEntered((prev) => prev ?? ((e.metaKey || e.ctrlKey) && seat ? 'chat' : 'first'));
    } else if (e.key === 'Escape' && entered) {
      e.preventDefault();
      e.stopPropagation();
      setEntered(undefined);
    }
  };

  const project = keptProject(seatId, projectPath);
  const placeholder = tr('newTab.placeholder');
  return (
    <NewTabFrame
      rootRef={rootRef}
      testId="new-tab-loading"
      busy
      onPaste={(e) => {
        const pasted = seat && !entered ? picturesOf(e.clipboardData) : [];
        if (pasted.length === 0) return;
        e.preventDefault();
        pictures.current.push(...pasted);
      }}
      field={{
        ref: fieldRef,
        value: text,
        // What Enter will start is what is written now, not what follows it.
        readOnly: !!entered,
        onChange: (e) => { setText(e.target.value); keepText(seatId, e.target.value); },
        onKeyDown,
        onCompositionStart: () => { composing.current = true; },
        onCompositionEnd: () => {
          composing.current = false;
          // After the browser has finished its own dispatch of this composition.
          setTimeout(() => latest.current());
        },
        placeholder,
        'aria-label': placeholder,
        'aria-expanded': false,
      }}
      project={seat && <NewTabProjectButton name={project ? familyLabelForPath(project) : tr('newTab.project.none')} expanded={false} onClick={focus} />}
    />
  );
}
