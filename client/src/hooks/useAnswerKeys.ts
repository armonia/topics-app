/**
 * The keys of ONE question on the page, whatever draws it: a deck card, the
 * form of a blocked tool, a plan, a permission, a question of the board. The
 * rule is `questionKey` (`lib/answerKeys.ts`); here is only its reading of the
 * page and what each act does to it.
 *
 * Who answers: the question that holds the focus, and nobody else. The one
 * exception is the chat field: while it is empty it lends its arrows and Enter
 * to the first question of ITS pane (`answerFromComposer`). So two panes, or a
 * terminal and a question, never answer the same key.
 *
 * The page is marked with attributes: `data-answer-option={i}` on each option,
 * `data-answer-field` around the free answer, `data-answer-send` on the button
 * that sends. The listener is native and on the root: React would bring here
 * the keys of a picture viewer too, through its portal.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { REFLEX_MS, keyFocusOf, keyPress, questionKey } from '../lib/answerKeys';
import { sayHint } from '../lib/sayHint';
import { shortcut } from '../lib/shortcutLabel';
import { tNow } from './useT';

interface AnswerKeysOptions {
  /** The question. Another one starts over: highlight, and the time since it appeared. */
  id: string;
  /** Highlighted at the start; nothing when nobody recommends anything. */
  recommended?: number | null;
  /** Marked already (single choice). The free answer counts as the last one. */
  picked?: number | null;
  multi?: boolean;
  consent?: boolean;
  /** An option answers by itself, with no send button after it. */
  leaves?: boolean;
  canSend?: boolean;
  busy?: boolean;
  /** It stops the agent: the chat field reaches it before the others. */
  blocking?: boolean;
  /** Chooses the option, as a click on it. */
  onPick?: (at: number) => void;
  /** Chooses it and sends. Where an option leaves by itself, it is the same as choosing it. */
  onAnswer?: (at: number) => void;
  onSend?: () => void;
}

interface Surface {
  root: HTMLElement;
  blocking: () => boolean;
  handle: (e: KeyboardEvent, fromComposer: boolean) => boolean;
  /** Puts the focus on the highlighted option, or on the question itself. */
  enter: () => void;
}

const surfaces: Surface[] = [];
const PANE = '[data-chat-topic-id]';

/** The question the chat field of `pane` works on: the one that stops the agent, else the oldest. */
function questionOf(pane: Element | null | undefined): Surface | undefined {
  const here = surfaces.filter((s) => pane && s.root.closest(PANE) === pane && s.root.getClientRects().length > 0);
  return here.find((s) => s.blocking()) ?? here[0];
}

/** When a chat field last had something in it: a double Enter empties it with the first and must not answer with the second. */
let filledAt = -Infinity;

/** A key pressed in the chat field. True: a question took it, which happens only while the field is `empty`. */
export function answerFromComposer(e: KeyboardEvent, field: HTMLElement, empty: boolean): boolean {
  if (!empty) filledAt = performance.now();
  if (performance.now() - filledAt < REFLEX_MS) return false;
  return questionOf(field.closest(PANE))?.handle(e, true) ?? false;
}

const optionsOf = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[data-answer-option]')];
const fieldOf = (root: HTMLElement) =>
  root.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-answer-field] :is(textarea, input:not([type=radio], [type=checkbox]))');

/** Whether the middle of `el` can be seen, through every box that scrolls around it. */
function inView(el: HTMLElement): boolean {
  const { top, height } = el.getBoundingClientRect();
  const middle = top + height / 2;
  if (middle < 0 || middle > window.innerHeight) return false;
  for (let box = el.parentElement; box; box = box.parentElement) {
    if (box.scrollHeight <= box.clientHeight || getComputedStyle(box).overflowY === 'visible') continue;
    const edge = box.getBoundingClientRect();
    if (middle < edge.top || middle > edge.bottom) return false;
  }
  return true;
}

/** Returns the highlighted place, for the caller to draw. */
export function useAnswerKeys(rootRef: RefObject<HTMLElement | null>, options: AnswerKeysOptions): number | null {
  const { id, recommended = null, picked = null } = options;
  const [mark, setMark] = useState({ id, picked, at: picked ?? recommended });
  // What was chosen with the pointer is where the arrows start from: WebKit
  // gives no focus to a clicked button. Adjusted while rendering, not in an effect.
  if (mark.id !== id) setMark({ id, picked, at: picked ?? recommended });
  else if (mark.picked !== picked) setMark({ id, picked, at: picked ?? mark.at });

  const latest = useRef({ ...options, at: mark.at });
  useLayoutEffect(() => { latest.current = { ...options, at: mark.at }; });
  const openedAt = useRef(0);
  /** The last thing done in here was a key: the focus must not be lost with the answer. */
  const byKey = useRef(false);

  // Another question in the same place (the next step of a form).
  useLayoutEffect(() => {
    openedAt.current = performance.now();
    const root = rootRef.current;
    if (byKey.current && root && document.activeElement === document.body) enterQuestion(root, latest.current.at);
  }, [id, rootRef]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const pane = root.closest(PANE);
    const goTo = (at: number) => {
      setMark((m) => ({ ...m, at }));
      enterQuestion(root, at);
    };
    const handle = (e: KeyboardEvent, fromComposer: boolean): boolean => {
      const o = latest.current;
      const target = e.target as HTMLElement;
      // A control that is not of the question (the menu of a card): its keys are its own.
      if (!fromComposer && target.closest('[data-answer-outside]')) return false;
      const els = optionsOf(root);
      const field = fieldOf(root);
      const focus = fromComposer ? 'composer' : keyFocusOf(target);
      // The field being written in, which on a card is not the free answer of the list.
      const written = focus === 'line' || focus === 'text' ? (target as HTMLInputElement) : field;
      const act = questionKey(keyPress(e), {
        focus,
        openForMs: performance.now() - openedAt.current,
        count: els.length + (field ? 1 : 0),
        at: o.at,
        fieldAt: field ? els.length : null,
        fieldEmpty: !written?.value,
        multi: !!o.multi,
        consent: !!o.consent,
        leaves: !!o.leaves,
        picked: o.picked ?? null,
        canSend: !!o.canSend,
        busy: !!o.busy,
      });
      if (!fromComposer) byKey.current = true;
      if (act.do === 'pass') return false;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (act.do === 'swallow') return true;
      if (act.do === 'move') { goTo(act.at); return true; }
      // From the chat field the question may be out of sight: it is shown first, not answered.
      const shown = (o.at !== null && els[o.at]) || root;
      if (fromComposer && !inView(shown)) { shown.scrollIntoView({ block: 'center' }); return true; }
      if (act.do === 'refuse') { sayHint(els[act.at] ?? root, tNow('ask.modEnterConfirms', { key: shortcut(tNow('ask.enterKey')) })); return true; }
      if (!('at' in act)) { o.onSend?.(); return true; }
      setMark((m) => ({ ...m, at: act.at }));
      (act.do === 'pick' ? o.onPick : o.onAnswer ?? o.onPick)?.(act.at);
      return true;
    };
    const onKey = (e: KeyboardEvent) => { handle(e, false); };
    const onFocus = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      const els = optionsOf(root);
      const at = target.closest('[data-answer-field]') ? els.length : els.indexOf(target);
      if (at >= 0) setMark((m) => (m.at === at ? m : { ...m, at }));
    };
    const onPointer = () => { byKey.current = false; };
    const surface: Surface = { root, blocking: () => !!latest.current.blocking, handle, enter: () => enterQuestion(root, latest.current.at) };
    surfaces.push(surface);
    root.addEventListener('keydown', onKey, true);
    root.addEventListener('focusin', onFocus);
    root.addEventListener('pointerdown', onPointer);
    return () => {
      surfaces.splice(surfaces.indexOf(surface), 1);
      root.removeEventListener('keydown', onKey, true);
      root.removeEventListener('focusin', onFocus);
      root.removeEventListener('pointerdown', onPointer);
      if (!byKey.current || !pane) return;
      // Answered from the keyboard: on to the next question, or back to the chat field.
      queueMicrotask(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const next = questionOf(pane);
        if (next) next.enter();
        else pane.querySelector<HTMLElement>('[data-testid="chat-message-input"]')?.focus();
      });
    };
  }, [rootRef]);

  // A disabled option loses the focus; when the send fails it is given back.
  const { busy = false } = options;
  useEffect(() => {
    const root = rootRef.current;
    if (!busy && byKey.current && root && document.activeElement === document.body) enterQuestion(root, latest.current.at);
  }, [busy, rootRef]);

  return mark.at;
}

function enterQuestion(root: HTMLElement, at: number | null): void {
  const els = optionsOf(root);
  const el = at === null ? null : els[at] ?? fieldOf(root);
  if (!el && !root.hasAttribute('tabindex')) root.tabIndex = -1;
  (el ?? root).focus();
}
