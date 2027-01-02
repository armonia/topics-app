/**
 * THE one rule for answering from the keyboard, for every dialog and every
 * question of the app: «this key, in this state, does this».
 *
 * Pure on purpose. `useModalDialog` asks it for the dialogs and `useAnswerKeys`
 * for the questions; neither decides anything on its own. The table a person
 * reads is in DESIGN.md, and it says the same things.
 */
import { isComposingKey } from './isComposingKey';

/** An Enter this close to the opening was meant for what was there before. */
export const REFLEX_MS = 400;

export interface KeyPress {
  key: string;
  /** Cmd, or Ctrl off the Mac. */
  mod: boolean;
  shift: boolean;
  alt: boolean;
  /** The key is being held down. */
  repeat: boolean;
  /** An input method is composing: the key is its own. */
  composing: boolean;
}

type RawKey = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'repeat' | 'isComposing' | 'keyCode'>;

export function keyPress(e: RawKey): KeyPress {
  return { key: e.key, mod: e.metaKey || e.ctrlKey, shift: e.shiftKey, alt: e.altKey, repeat: e.repeat, composing: isComposingKey(e) };
}

/**
 * What the focus rests on, as far as the keys care. `line` and `text` are
 * fields of one or many lines, `own` a field whose Enter already means
 * something else, `send` the button that sends a question's form, `none` anything that does nothing with Enter.
 */
export type KeyFocus = 'none' | 'option' | 'send' | 'button' | 'line' | 'text' | 'own' | 'composer';

/**
 * How the main answer is given. `enter`: Enter, or Cmd+Enter. `mod`: Cmd+Enter
 * alone, for what cannot be undone. `form`: as `enter`, in a dialog that also
 * has a many-line field, where only Cmd+Enter works from everywhere: that is
 * the key its button shows.
 */
export type MainKey = 'enter' | 'mod' | 'form';

interface DialogState {
  focus: KeyFocus;
  openForMs: number;
  /** `null`: the dialog has no main answer. */
  main: { key: MainKey; disabled: boolean } | null;
}

/** `confirm` presses the main button, `swallow` stops the key, `pass` leaves it to whoever has the focus. */
export function dialogKey(press: KeyPress, { focus, openForMs, main }: DialogState): 'confirm' | 'swallow' | 'pass' {
  if (press.key !== 'Enter' || press.composing || press.shift || press.alt || !main) return 'pass';
  if (!press.mod && (focus === 'text' || focus === 'own')) return 'pass';
  if (press.repeat || openForMs < REFLEX_MS) return 'swallow';
  if (!press.mod && focus === 'button') return 'pass';
  if (main.disabled) return 'swallow';
  return press.mod || main.key !== 'mod' ? 'confirm' : 'swallow';
}

interface QuestionState {
  focus: KeyFocus;
  openForMs: number;
  /** Every place the arrows stop on, the free answer included. */
  count: number;
  /** The highlighted one. */
  at: number | null;
  /** Which of them is the free answer: a field to write in, not an option. */
  fieldAt: number | null;
  /** The free answer is empty, so the arrows may leave it. */
  fieldEmpty: boolean;
  multi: boolean;
  /** Money, public, people, irreversible, a plan, a permission: no option on a plain Enter. */
  consent: boolean;
  /** An option answers by itself; otherwise it is marked and a button sends. */
  leaves: boolean;
  /** The option already marked. */
  picked: number | null;
  canSend: boolean;
  busy: boolean;
}

/**
 * `move` highlights, `pick` chooses the option as a click does, `answer`
 * chooses it and sends, `send` sends what is already chosen or written.
 * `refuse` stops an Enter on an option that takes Cmd+Enter, and says so.
 */
export type QuestionAct =
  | { do: 'pass' | 'swallow' | 'send' }
  | { do: 'move' | 'pick' | 'answer' | 'refuse'; at: number };

const PASS: QuestionAct = { do: 'pass' };
const SWALLOW: QuestionAct = { do: 'swallow' };
const STEP: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };

export function questionKey(press: KeyPress, s: QuestionState): QuestionAct {
  if (press.composing) return PASS;
  const onKey = s.focus === 'option' || s.focus === 'send';
  // On a button the browser would take these as a plain Enter.
  if (press.key === 'Enter' && (press.shift || press.alt)) return onKey ? SWALLOW : PASS;
  if (press.alt) return PASS;
  const writing = s.focus === 'line' || s.focus === 'text';
  if (press.key in STEP) {
    if (press.mod || press.shift || s.count === 0) return PASS;
    // From the chat field only the way in: ArrowUp there brings back the last prompt.
    if (s.focus === 'composer') return press.key === 'ArrowDown' ? { do: 'move', at: s.at ?? 0 } : PASS;
    if (writing && (!s.fieldEmpty || press.key === 'ArrowLeft' || press.key === 'ArrowRight')) return PASS;
    const step = STEP[press.key]!;
    const to = s.at === null ? (step > 0 ? 0 : s.count - 1) : s.at + step;
    return { do: 'move', at: Math.min(Math.max(to, 0), s.count - 1) };
  }
  if (/^[1-9]$/.test(press.key)) {
    const at = Number(press.key) - 1;
    if (press.mod || writing || s.focus === 'composer' || at >= s.count) return PASS;
    if (press.repeat || s.openForMs < REFLEX_MS || s.busy) return SWALLOW;
    return { do: at === s.fieldAt || (s.consent && s.leaves) ? 'move' : 'pick', at };
  }
  // The space bar would press the option the arrows brought the focus to: a
  // sentence begun after them would give the consent at its first space.
  if (press.key === ' ' && s.focus === 'option' && s.consent && s.leaves) return SWALLOW;
  if (press.key !== 'Enter') return PASS;
  if (!press.mod && s.focus === 'text') return PASS;
  // Words in the field were typed after the question appeared: that Enter is no reflex.
  // Under a consent they may be a draft found there, so the plain one still waits.
  const written = writing && !s.fieldEmpty;
  const reflex = s.openForMs < REFLEX_MS && !(written && (press.mod || !s.consent));
  if (press.repeat || reflex || s.busy) return SWALLOW;
  const onOption = s.at !== null && s.at !== s.fieldAt && !writing ? s.at : null;
  if (press.mod) {
    if (onOption !== null && !s.multi) return { do: 'answer', at: onOption };
    return s.canSend ? { do: 'send' } : SWALLOW;
  }
  if (s.focus === 'button') return PASS;
  // The guard is against a yes by reflex on a ready option: a sentence written by hand is none.
  if (s.consent && !written) return onOption !== null && (!s.multi || s.canSend) ? { do: 'refuse', at: onOption } : SWALLOW;
  if (s.focus === 'line' || s.focus === 'send') return PASS;
  if (s.multi) return SWALLOW;
  if (onOption === null) {
    if (s.focus === 'composer') return SWALLOW;
    if (s.at !== null) return { do: 'move', at: s.at };
    return s.canSend && !s.leaves ? { do: 'send' } : SWALLOW;
  }
  return !s.leaves && onOption === s.picked && s.canSend ? { do: 'send' } : { do: 'pick', at: onOption };
}

/** The classes whose options a plain Enter never gives. */
const CONSENT_CLASSES: ReadonlySet<string> = new Set(['money', 'public', 'people', 'irreversible']);
export const isConsentClass = (askClass: string | null | undefined): boolean => !!askClass && CONSENT_CLASSES.has(askClass);

interface AskedQuestion {
  class?: string | null;
  confirmation?: boolean;
  options: readonly { approve_task_ids?: readonly string[]; enable_job_ids?: readonly string[]; approve_command?: string }[];
}

/** Its answer commits the person: its class says so, it confirms a send, or an option releases cards, switches jobs on or approves a command. */
export const isConsentQuestion = (q: AskedQuestion): boolean =>
  !!q.confirmation || isConsentClass(q.class) || q.options.some((o) => !!o.approve_task_ids?.length || !!o.enable_job_ids?.length || !!o.approve_command);

const NOT_A_LINE = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'image']);

/** What the focus rests on, read from the page. */
export function keyFocusOf(el: Element | null): KeyFocus {
  if (!el) return 'none';
  if (el.hasAttribute('data-own-enter')) return 'own';
  if (el.hasAttribute('data-answer-option')) return 'option';
  if (el.hasAttribute('data-answer-send')) return 'send';
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || (el as HTMLElement).isContentEditable) return 'text';
  if (tag === 'INPUT') return NOT_A_LINE.has((el as HTMLInputElement).type) ? 'none' : 'line';
  if (tag === 'BUTTON' || tag === 'A' || tag === 'SELECT' || tag === 'SUMMARY' || el.getAttribute('role') === 'button') return 'button';
  return 'none';
}
