/**
 * THE SYSTEM NOTICES, one at a time in one place: the computer is busy, the
 * link is lost, writes are held, a new version, the person's key. What asks the
 * person about WORK (a question, a finished chat) is not here: it has its row
 * and the bell.
 *
 * Every source draws its own words (`SystemNotice`) into the two boxes the bar
 * offers; this store only says who is first and where the bar is.
 */
import { create } from 'zustand';

export type NoticeTone = 'danger' | 'wait' | 'info';
const URGENCY: readonly NoticeTone[] = ['danger', 'wait', 'info'];

/** The sources, in the order they win a tie. */
export const NOTICE_ORDER = ['degraded', 'server', 'link', 'hold', 'key', 'heat', 'plan', 'release', 'build'] as const;
export type NoticeId = (typeof NOTICE_ORDER)[number];

export interface NoticeEntry { id: NoticeId; tone: NoticeTone }

/** The gravest first: what is broken, then what waits, then what is only to know. */
export function orderNotices(entries: readonly NoticeEntry[]): NoticeEntry[] {
  return [...entries].sort((a, b) => URGENCY.indexOf(a.tone) - URGENCY.indexOf(b.tone) || NOTICE_ORDER.indexOf(a.id) - NOTICE_ORDER.indexOf(b.id));
}

interface NoticesState {
  entries: NoticeEntry[];
  /** The bar's own boxes, where the first notice writes its line and every one its explanation. */
  line: HTMLElement | null;
  panel: HTMLElement | null;
  /** The explanations are open over the line. */
  open: boolean;
  /** On the phone: the panel of the chat in front holds the notice as a sign, unless the column covers it. */
  inChat: boolean;
  columnOpen: boolean;
}

export const useNotices = create<NoticesState>(() => ({ entries: [], line: null, panel: null, open: false, inChat: false, columnOpen: false }));

/** The panel of the chat holds the notice: the band has none, so the two are never drawn together. */
export const noticeSitsInChat = (s: Pick<NoticesState, 'inChat' | 'columnOpen'>): boolean => s.inChat && !s.columnOpen;

export const noticeActions = {
  /** Raises or changes one; returns how to take it down. */
  raise(entry: NoticeEntry): () => void {
    useNotices.setState((s) => ({ entries: orderNotices([...s.entries.filter((e) => e.id !== entry.id), entry]) }));
    // The last one gone, the box is shut: the next notice waits for its own press.
    return () => useNotices.setState((s) => { const entries = s.entries.filter((e) => e.id !== entry.id); return entries.length ? { entries } : { entries, open: false }; });
  },
  setOpen: (open: boolean) => useNotices.setState({ open }),
  setInChat: (inChat: boolean) => useNotices.setState({ inChat }),
  setColumnOpen: (columnOpen: boolean) => useNotices.setState({ columnOpen }),
  /** Runs a command of the box: shut first and back on the line, so what the command opens can give the focus back there. */
  run(command: (bar: HTMLElement | null) => void) {
    const { line } = useNotices.getState();
    useNotices.setState({ open: false });
    const bar = line?.closest('button') ?? null;
    bar?.focus({ preventScroll: true });
    command(bar);
  },
  setLine: (line: HTMLElement | null) => useNotices.setState({ line }),
  setPanel: (panel: HTMLElement | null) => useNotices.setState({ panel }),
};
