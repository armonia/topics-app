import '../../../lib/i18n-board-words';
/**
 * «PER TE», the page the board opens on: on the left one list of what waits for you, newest first; a row that is more
 * than a question says so beside its project. After the last one, closed: the news, and what does not wait for you.
 * On the right one request. On a phone one of the two at a time. An answer opens the
 * next one and stays undoable for the pause every decision of the board has (`state/cardDecisions.ts`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Eye, Hand } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import type { BoardTask } from '../../../lib/board';
import type { Locale } from '../../../lib/i18n';
import { HOLD_MS, forgetUnsent, useDecisions, useUnsent } from '../../../state/cardDecisions';
import { useFindPaneId } from '../../../state/findRegistry';
import { useClaimImmersive } from '../../../state/immersiveDetail';
import { setPaneBack } from '../../../state/paneBack';
import { Button, RowButton, TextButton } from '../../../ui/primitives/Button';
import type { LiveUsage } from '../constants';
import { HANDS_KINDS } from '../../../../../shared/person-wait';
import { Receipt, WaitAge } from '../ReviewFace';
import { ForYouRequest, type ForYouKeys } from './ForYouRequest';
import { ASIDE_REASONS, FOR_YOU_GROUPS, newestFirst, nextCard, type ForYou, type ForYouGroup } from './forYouModel';
import { forYouPlace } from './forYouPlace';
import { forYouTitle, waitingSince } from './forYouText';
import { prefetchCard } from './useFullCard';
import { WorkingRows } from './WorkingRows';

/** Under this the list and the request do not both fit: one at a time, as on a phone. */
const BOTH_FROM = 720;
/** What a row takes when it is more than a question, said by its icon: look at something, or do it by hand. */
const GESTURE = { look: Eye, do: Hand } as const;

export function ForYouView({ boardId, sorted, working, liveById, loading, narrow: phone, locale, projectLabel, projectName, onOpenCard, onRefetch }: {
  boardId: string;
  sorted: ForYou;
  working: readonly BoardTask[];
  liveById: ReadonlyMap<string, LiveUsage>;
  loading: boolean;
  narrow: boolean;
  locale: Locale;
  /** The project's name; absent on a project's own board. */
  projectLabel?: (projectId: string) => ReactNode;
  /** A project's own board: said in the title of the list, there being no filter on the bar to say it. */
  projectName?: string;
  onOpenCard: (id: string) => void;
  onRefetch: () => void;
}) {
  const tr = useT();
  const decisions = useDecisions();
  const answered = useCallback((id: string) => { const phase = decisions.get(id)?.phase; return !!phase && phase !== 'changing'; }, [decisions]);
  const place = forYouPlace(boardId);
  const [chosen, setChosen] = useState<string | null>(() => place.chosen);
  /** The last card answered from here: its «Undo» stays in view over the next one. */
  const [last, setLast] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => place.open);
  const toggle = (key: string) => setOpen((was) => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  const root = useRef<HTMLDivElement>(null);
  // A tablet beside its sidebar is as tight as a phone: the pane's own width decides. 0 until it has been read, and
  // nothing is picked on its own before that: a card opened then would stay over the list once the pane proves tight.
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const narrow = phone || (width > 0 && width < BOTH_FROM);

  const [stamps] = useState(() => new Map<string, string>());
  /** Put off with «Later»: at the foot of the list, the latest last. */
  const [later, setLater] = useState<readonly string[]>(() => place.later);
  useEffect(() => { Object.assign(forYouPlace(boardId), { chosen, later, open }); }, [boardId, chosen, later, open]);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = forYouPlace(boardId).top; }, [boardId]);
  /** The requests in the order they are read: one list, newest first, one row a card. */
  const requests = useMemo(
    () => newestFirst([...sorted.groups.look, ...sorted.groups.decide, ...sorted.groups.do], stamps, waitingSince).sort((a, b) => later.indexOf(a.id) - later.indexOf(b.id)),
    [sorted, stamps, later],
  );
  /** News asks nothing: it stands under the requests, closed, and is in no number. */
  const news = useMemo(() => newestFirst(sorted.groups.news, stamps, waitingSince), [sorted, stamps]);
  const groupOf = (card: BoardTask): ForYouGroup | null => FOR_YOU_GROUPS.find((g) => sorted.groups[g].includes(card)) ?? null;
  /** Theirs, with a question to be said again: closed too, and in no number. */
  const unclear = useMemo(() => newestFirst(sorted.unclear, stamps, waitingSince), [sorted, stamps]);
  const asideCards = useMemo(() => ASIDE_REASONS.flatMap((r) => sorted.aside[r]), [sorted]);

  // Beside the list something is always open; on a phone only what was tapped.
  const found = requests.find((c) => c.id === chosen) ?? news.find((c) => c.id === chosen) ?? unclear.find((c) => c.id === chosen) ?? asideCards.find((c) => c.id === chosen);
  const current = found ?? (narrow || !width ? undefined : requests.find((c) => !answered(c.id)) ?? requests[0]);
  // The first one shown is the chosen one from then on: a delivery arriving above must not swap it while it is read.
  if (current && current.id !== chosen) setChosen(current.id);

  const nextId = current ? nextCard(requests, current.id, answered) : null;
  const upcoming = requests.find((c) => c.id === nextId);
  useEffect(() => { if (upcoming) prefetchCard(upcoming); }, [upcoming]);

  const latest = useRef({ requests, answered });
  useEffect(() => { latest.current = { requests, answered }; });
  const onAnswered = useCallback((id: string) => {
    setLast(id);
    setChosen(nextCard(latest.current.requests, id, latest.current.answered));
  }, []);

  useClaimImmersive(root, phone && !!current);
  // On a phone the open request borrows the title row: its back arrow returns to the list, and it says where one is.
  const paneId = useFindPaneId();
  // ONE NUMBER, AT THE SAME INSTANT AS THE BOARD BUTTON: an answer given, its «Undo» still running, is already out of
  // every count, and «Undo» puts it back.
  const counted = useMemo(() => requests.filter((c) => !answered(c.id)), [requests, answered]);
  const position = current ? counted.indexOf(current) + 1 : 0;
  const openAt = phone && current ? (position ? tr('board.forYou.position', { n: position, total: counted.length }) : '') : null;
  useLayoutEffect(() => {
    if (!paneId || openAt === null) return;
    return setPaneBack(paneId, { title: tr('board.forYou.title'), detail: openAt, back: () => setChosen(null) });
  }, [paneId, openAt, tr]);
  // Answering removes the button that had the focus: it comes back here, so the next card still hears the keys.
  useEffect(() => { if (!narrow && document.activeElement === document.body) root.current?.focus({ preventScroll: true }); }, [current?.id, narrow]);

  const onLater = useCallback((id: string) => {
    setChosen(nextCard(latest.current.requests, id, latest.current.answered));
    setLater((was) => [...was.filter((x) => x !== id), id]);
  }, []);

  const go = (step: 1 | -1) => {
    const at = requests.findIndex((c) => c.id === current?.id);
    const to = requests[Math.min(requests.length - 1, Math.max(0, at + step))];
    if (!to) return;
    setChosen(to.id);
    requestAnimationFrame(() => root.current?.querySelector(`[data-for-you-row="${to.id}"]`)?.scrollIntoView({ block: 'nearest' }));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    // In a field every key is a letter.
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || target.closest('input, textarea, [contenteditable="true"]')) return;
    if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); go(1); }
    else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); go(-1); }
    else if (e.key === 'r') { e.preventDefault(); root.current?.querySelector<HTMLInputElement>('[data-answer-field] input')?.focus(); }
  };
  const keys = useRef<ForYouKeys>(null);
  // The numbers and the Enter that confirms them are read before the card's own answer keys see them.
  const onKeyDownCapture = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    // Not from a picture opened over the board, and never from a field.
    if (!e.currentTarget.contains(target) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || target.closest('input, textarea, [contenteditable="true"]')) return;
    let taken = false;
    if (/^[1-9]$/.test(e.key)) { taken = true; if (!e.repeat) keys.current?.number(Number(e.key) - 1); }
    else if (e.key === 'Enter' && !e.repeat) taken = keys.current?.enter(target) ?? false;
    else if (e.key === 'Escape') taken = keys.current?.drop() ?? false;
    if (taken) { e.preventDefault(); e.stopPropagation(); }
  };

  const lastDecision = last && last !== current?.id ? decisions.get(last) : undefined;
  const undoStrip = lastDecision && (lastDecision.phase === 'held' || lastDecision.phase === 'sending') && (
    <div data-testid="for-you-undo" className="shrink-0 border-b border-app-border px-4 pb-1.5 pt-0.5">
      <p className="mt-1 truncate text-compact leading-4 text-app-text-secondary">{lastDecision.task.text}</p>
      <Receipt decision={lastDecision} onChange={() => {}} onUndo={() => { setChosen(lastDecision.task.id); setLast(null); }} />
    </div>
  );
  // A choice the window took with it: said, never sent behind the person's back.
  // The one of the request on screen says it there, beside its answers: never twice.
  const unsentStrip = useUnsent().filter((u) => u.id !== current?.id).slice(-3).map((u) => (
    <div key={u.id} data-testid="for-you-unsent" role="status" className="flex shrink-0 items-start gap-2 border-b border-app-border px-4 py-2">
      <p className="min-w-0 flex-1 break-words text-compact leading-4 text-app-text">{tr('board.forYou.unsent', { answer: u.said, title: u.title, seconds: String(HOLD_MS / 1000) })}</p>
      <Button testId="for-you-unsent-ok" variant="ghost" onClick={() => forgetUnsent(u.id)} className="coarse:h-11">{tr('board.forYou.unsentOk')}</Button>
    </div>
  ));

  /** `words`: the question, not the card's name, where the row asks: the name is in the whole card. */
  const row = (card: BoardTask, words: string = forYouTitle(card, tr)) => {
    const decision = decisions.get(card.id);
    const selected = !narrow && card.id === current?.id;
    const needs = card.humanAskKind && HANDS_KINDS.has(card.humanAskKind) ? tr(`board.forYou.needs.${card.humanAskKind}`) : null;
    const kind = groupOf(card);
    const gesture = kind === 'look' || kind === 'do' ? kind : null;
    const Gesture = gesture && GESTURE[gesture];
    return (
      <li key={card.id} data-for-you-row={card.id} data-answered={answered(card.id) ? '' : undefined}>
        <RowButton
          data-testid="for-you-row" aria-current={selected ? 'true' : undefined} onClick={() => setChosen(card.id)}
          className={`block w-full rounded-lg px-3 py-1 text-left ${selected ? 'bg-black/[0.07] dark:bg-white/[0.09]' : 'hover:bg-app-hover'}`}
        >
          <span className="line-clamp-3 break-words text-body-lg leading-5 text-app-text">{words}</span>
          {/* Centred, not on the baseline: a box that opens with an icon has the icon's foot as its baseline, and the time
              on the right would hang below the project's name. */}
          <span className="flex items-center gap-2 text-compact leading-4 text-app-text-secondary">
            {decision && decision.phase !== 'changing'
              ? <span className="flex min-w-0 flex-1 items-center gap-1"><Check className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" /><span className="truncate">{decision.said}</span></span>
              : (
                <span className="flex min-w-0 flex-1 items-center gap-1">
                  {Gesture && (
                    <span data-gesture={gesture} title={tr(`board.forYou.group.${gesture}`)} className="flex shrink-0 items-center text-app-text-muted">
                      <Gesture className="h-3 w-3" aria-hidden="true" />
                      <span className="sr-only">{tr(`board.forYou.group.${gesture}`)}</span>
                    </span>
                  )}
                  <span className="truncate">{needs ?? projectLabel?.(card.projectId)}</span>
                </span>
              )}
            <WaitAge iso={stamps.get(card.id) ?? waitingSince(card)} locale={locale} className="shrink-0 tabular-nums" />
          </span>
        </RowButton>
      </li>
    );
  };
  const heading = (label: string, n: number) => (
    <h4 className="px-3 pb-0.5 pt-2 text-compact font-medium leading-4 text-app-text-secondary">{label} <span className="tabular-nums">{n}</span></h4>
  );
  /** A closed row under the list: its words, and the cards once opened. */
  const fold = (key: string, label: ReactNode) => (
    <TextButton tone="quiet" data-testid={`for-you-${key}-toggle`} aria-expanded={open.has(key)} onClick={() => toggle(key)} className="flex w-full items-center gap-1 px-3 py-1 text-left text-compact! coarse:min-h-11">
      {open.has(key) ? <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
      <span className="min-w-0 truncate">{label}</span>
    </TextButton>
  );

  // Everything that does not wait for you is one row: who is at work first, then the others, each said once.
  const unclearIds = new Set(unclear.map((t) => t.id));
  const atWorkOnly = working.filter((t) => !unclearIds.has(t.id));
  const atWork = new Set(atWorkOnly.map((t) => t.id));
  const asideCount = atWorkOnly.length + asideCards.filter((c) => !atWork.has(c.id)).length;
  const listColumn = (
    <div data-testid="for-you-list" className={`flex min-h-0 flex-col ${narrow ? 'w-full pb-[calc(var(--mobile-band-own-h,0rem)+--spacing(1))]' : 'w-84 shrink-0 border-r border-app-border @roomy-for-you:w-104'} ${narrow && current ? 'invisible' : ''}`}>
      {narrow && !current && undoStrip}
      {unsentStrip}
      {projectName && <h3 data-testid="for-you-project" className="shrink-0 truncate px-4.5 pt-2 text-compact font-medium leading-4 text-app-text-secondary">{tr('board.forYou.inProject', { project: projectName })}</h3>}
      <div ref={scroller} data-testid="for-you-scroll" onScroll={(e) => { forYouPlace(boardId).top = e.currentTarget.scrollTop; }} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 pt-1 [overflow-anchor:none]">
        {counted.length === 0 && <p className="px-3 py-3 text-body-lg text-app-text-secondary">{tr(loading ? 'common.loading' : 'board.forYou.empty')}</p>}
        <ul data-testid="for-you-requests">{requests.map((c) => row(c))}</ul>
        {(news.length > 0 || unclear.length > 0 || asideCount > 0) && (
          // After the last request, read with the list: closed rows, each with what it holds.
          <div data-testid="for-you-foot" className="mt-2 border-t border-app-border pt-1">
            {news.length > 0 && (
              <section data-testid="for-you-news">
                {fold('news', tr(news.length === 1 ? 'board.forYou.news.one' : 'board.forYou.news.many', { n: news.length }))}
                {open.has('news') && <ul>{news.map((c) => row(c))}</ul>}
              </section>
            )}
            {unclear.length > 0 && (
              <section data-testid="for-you-unclear">
                {fold('unclear', tr('board.forYou.unclear', { n: unclear.length }))}
                {open.has('unclear') && (
                  <>
                    <p className="px-3 pb-0.5 pt-1 text-compact leading-4 text-app-text-secondary">{tr('board.forYou.unclearWhy')}</p>
                    <ul>{unclear.map((c) => row(c))}</ul>
                  </>
                )}
              </section>
            )}
            {asideCount > 0 && (
              <section data-testid="for-you-aside">
                {fold('aside', tr('board.forYou.aside', { n: asideCount }))}
                {open.has('aside') && (
                  <>
                    {atWorkOnly.length > 0 && (
                      <div data-testid="for-you-working">
                        {heading(tr('board.forYou.group.working'), atWorkOnly.length)}
                        <ul>{atWorkOnly.map((t) => <WorkingRows key={t.id} task={t} live={liveById.get(t.id)} locale={locale} onOpen={onOpenCard} />)}</ul>
                      </div>
                    )}
                    {ASIDE_REASONS.map((r) => {
                      const cards = sorted.aside[r].filter((c) => !atWork.has(c.id));
                      return cards.length > 0 && (
                        <div key={r} data-testid={`for-you-aside-${r}`}>
                          {heading(tr(`board.forYou.why.${r}`), cards.length)}
                          {/* A row that asks nothing of you says which card it is, never a question or its asker's advice. */}
                          <ul>{cards.map((c) => row(c, c.text))}</ul>
                        </div>
                      );
                    })}
                  </>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    // The board's bar floats over what is under it: the two columns start below it.
    <div ref={root} data-testid="for-you-view" tabIndex={-1} onKeyDown={onKeyDown} onKeyDownCapture={onKeyDownCapture} className="@container flex min-h-0 flex-1 flex-col pt-(--chat-gutter) outline-none">
      <div className="relative flex min-h-0 flex-1">
        {listColumn}
        {current ? (
          <div className={`flex min-h-0 min-w-0 flex-col ${narrow ? 'absolute inset-0 bg-app-bg' : 'flex-1'}`}>
            {undoStrip}
            <ForYouRequest
              key={current.id} keys={keys} task={current} project={projectLabel?.(current.projectId)} position={position} total={counted.length}
              locale={locale} narrow={narrow} phone={phone} onBack={narrow && !phone ? () => setChosen(null) : undefined} onOpenCard={onOpenCard} onAnswered={onAnswered} onLater={onLater} group={groupOf(current)} onRefetch={onRefetch}
            />
          </div>
        ) : !narrow && <div className="flex min-w-0 flex-1 flex-col">{undoStrip}</div>}
      </div>
    </div>
  );
}
