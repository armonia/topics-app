import '../../../lib/i18n-board-words';
/**
 * «PER TE», the page the board opens on: on the left what waits for you split by the gesture it takes, who is working
 * and the count of what is not yours; on the right one request. On a phone one of the two at a time. An answer opens the
 * next one and stays undoable for the pause every decision of the board has (`state/cardDecisions.ts`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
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
import { ASIDE_REASONS, byTopic, FOR_YOU_GROUPS, newestFirst, nextCard, type ForYou, type ForYouGroup } from './forYouModel';
import { forYouTitle, waitingSince } from './forYouText';
import { prefetchCard } from './useFullCard';
import { WorkingRows } from './WorkingRows';

/** Under this the list and the request do not both fit: one at a time, as on a phone. */
const BOTH_FROM = 720;
/** Rows of a group, and of who is at work, before «N more»: three groups and who is working fit a laptop screen. */
const SHOWN = 3;
const SHOWN_WORKING = 1;

export function ForYouView({ sorted, working, liveById, loading, narrow: phone, locale, projectLabel, onOpenCard, onRefetch }: {
  sorted: ForYou;
  working: readonly BoardTask[];
  liveById: ReadonlyMap<string, LiveUsage>;
  loading: boolean;
  narrow: boolean;
  locale: Locale;
  /** The project's name; absent on a project's own board. */
  projectLabel?: (projectId: string) => ReactNode;
  onOpenCard: (id: string) => void;
  onRefetch: () => void;
}) {
  const tr = useT();
  const decisions = useDecisions();
  const answered = useCallback((id: string) => { const phase = decisions.get(id)?.phase; return !!phase && phase !== 'changing'; }, [decisions]);
  const [chosen, setChosen] = useState<string | null>(null);
  /** The last card answered from here: its «Undo» stays in view over the next one. */
  const [last, setLast] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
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
  /** Put off with «Later», for as long as the page is open: at the foot of their group, the latest last. */
  const [later, setLater] = useState<readonly string[]>([]);
  const groups = useMemo(() => {
    const at = (g: ForYouGroup) => byTopic(newestFirst(sorted.groups[g], stamps, waitingSince).sort((a, b) => later.indexOf(a.id) - later.indexOf(b.id)));
    return { look: at('look'), decide: at('decide'), do: at('do'), news: at('news') };
  }, [sorted, stamps, later]);
  /** The requests in the order they are read. */
  const requests = useMemo(() => FOR_YOU_GROUPS.flatMap((g) => groups[g]), [groups]);
  const asideCards = useMemo(() => ASIDE_REASONS.flatMap((r) => sorted.aside[r]), [sorted]);

  // Beside the list something is always open; on a phone only what was tapped.
  const found = requests.find((c) => c.id === chosen) ?? asideCards.find((c) => c.id === chosen);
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
  // every count, and «Undo» puts it back. News asks nothing: it has no number and is not in the total.
  const counted = useMemo(() => requests.filter((c) => !groups.news.includes(c) && !answered(c.id)), [requests, groups, answered]);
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

  /** `together`: the cards of one subject folded into this one row, which a tap opens into its cards. */
  const row = (card: BoardTask, together: readonly BoardTask[] = []) => {
    const decision = decisions.get(card.id);
    const selected = !narrow && card.id === current?.id;
    // On one screen the first tap only opens the row: opening a card would hide the others again.
    const pick = () => {
      if (together.length < 2) { setChosen(card.id); return; }
      toggle(`topic:${card.humanAskTopic}`);
      if (!narrow) setChosen(card.id);
    };
    const needs = card.humanAskKind && HANDS_KINDS.has(card.humanAskKind) ? tr(`board.forYou.needs.${card.humanAskKind}`) : null;
    return (
      <li key={card.id} data-for-you-row={card.id}>
        <RowButton
          data-testid="for-you-row" aria-current={selected ? 'true' : undefined} aria-expanded={together.length > 1 ? false : undefined} onClick={pick}
          className={`block w-full rounded-lg px-3 py-1 text-left ${selected ? 'bg-black/[0.07] dark:bg-white/[0.09]' : 'hover:bg-app-hover'}`}
        >
          {/* The question, not the card's name: the name is in the whole card. */}
          <span className="line-clamp-2 break-words text-body-lg leading-5 text-app-text">{forYouTitle(card, tr)}</span>
          <span className="flex items-baseline gap-2 text-compact leading-4 text-app-text-secondary">
            {decision && decision.phase !== 'changing'
              ? <span className="flex min-w-0 flex-1 items-center gap-1"><Check className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" /><span className="truncate">{decision.said}</span></span>
              : <span className="min-w-0 flex-1 truncate">{needs ?? projectLabel?.(card.projectId)}{together.length > 1 && ` · ${tr('board.forYou.together', { n: together.length })}`}</span>}
            <WaitAge iso={stamps.get(card.id) ?? waitingSince(card)} locale={locale} className="shrink-0 tabular-nums" />
          </span>
        </RowButton>
      </li>
    );
  };
  /** One row per card, one for all the cards of a subject. */
  const rowsOf = (cards: readonly BoardTask[]) => cards.reduce<BoardTask[][]>((rows, card) => {
    const last = rows.at(-1);
    if (card.humanAskTopic && last?.[0]?.humanAskTopic === card.humanAskTopic) last.push(card);
    else rows.push([card]);
    return rows;
  }, []);
  const groupSection = (g: ForYouGroup) => {
    const cards = groups[g];
    if (cards.length === 0) return null;
    const rows = rowsOf(cards);
    // The open request is never folded away.
    const drawn = folded(g, rows, SHOWN, (r) => r.some((c) => c.id === current?.id));
    return (
      <section key={g} data-testid={`for-you-group-${g}`}>
        {heading(tr(`board.forYou.group.${g}`), cards.filter((c) => !answered(c.id)).length)}
        {/* A subject is one row until it is opened, or until one of its cards is the one read. */}
        <ul>{drawn.flatMap((r) => (r.length > 1 && (open.has(`topic:${r[0]!.humanAskTopic}`) || r.some((c) => c.id === current?.id)) ? r.map((c) => row(c)) : [row(r[0]!, r)]))}</ul>
        {more(g, rows.length, drawn.length, SHOWN, (n) => tr('board.forYou.more', { n }))}
      </section>
    );
  };
  const heading = (label: string, n: number) => (
    <h3 className="px-3 pb-0.5 pt-3 text-body-lg font-semibold leading-5 text-app-text">
      {label} <span className="ml-1 font-normal tabular-nums text-app-text-secondary">{n}</span>
    </h3>
  );
  /** Folded: the first ones and the one being read. A single hidden row is shown instead of being announced. */
  function folded<T>(key: string, rows: readonly T[], limit: number, kept: (row: T) => boolean = () => false): readonly T[] {
    if (open.has(key)) return rows;
    const some = rows.filter((r, i) => i < limit || kept(r));
    return rows.length - some.length === 1 ? rows : some;
  }
  /** «N more» says how many are hidden; with none hidden it folds back, where there is something to fold. */
  const more = (key: string, total: number, drawn: number, limit: number, label: (hidden: number) => string) => (total > drawn || (open.has(key) && total > limit + 1)) && (
    <TextButton tone="quiet" data-testid={`for-you-more-${key}`} aria-expanded={total === drawn} onClick={() => toggle(key)} className="px-3 py-1 text-compact! coarse:min-h-11">
      {total === drawn ? tr('board.forYou.less') : label(total - drawn)}
    </TextButton>
  );

  const asideCount = asideCards.length;
  const listColumn = (
    <div data-testid="for-you-list" className={`flex min-h-0 flex-col ${narrow ? 'w-full pb-[calc(var(--mobile-band-own-h,0rem)+--spacing(1))]' : 'w-84 shrink-0 border-r border-app-border @roomy-for-you:w-104'} ${narrow && current ? 'invisible' : ''}`}>
      {narrow && !current && undoStrip}
      {unsentStrip}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 [overflow-anchor:none]">
        {counted.length === 0 && <p className="px-3 py-4 text-body-lg text-app-text-secondary">{tr(loading ? 'common.loading' : 'board.forYou.empty')}</p>}
        {FOR_YOU_GROUPS.filter((g) => g !== 'news').map(groupSection)}
        {asideCount > 0 && (
          <section data-testid="for-you-aside" className="mt-2 border-t border-app-border pt-2">
            <TextButton tone="quiet" data-testid="for-you-aside-toggle" aria-expanded={open.has('aside')} onClick={() => toggle('aside')} className="flex w-full items-center gap-1 px-3 py-1 text-left text-compact! coarse:min-h-11">
              {open.has('aside') ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
              {tr('board.forYou.aside', { n: asideCount })}
            </TextButton>
            {open.has('aside') && ASIDE_REASONS.map((r) => sorted.aside[r].length > 0 && (
              <div key={r} data-testid={`for-you-aside-${r}`}>
                <h4 className="px-3 pb-0.5 pt-2 text-compact font-medium leading-4 text-app-text-secondary">{tr(`board.forYou.why.${r}`)} <span className="tabular-nums">{sorted.aside[r].length}</span></h4>
                <ul>{sorted.aside[r].map((c) => row(c))}</ul>
              </div>
            ))}
          </section>
        )}
        {/* Under everything: it asks nothing and is not counted. */}
        {groups.news.length > 0 && <div className="mt-2 border-t border-app-border">{groupSection('news')}</div>}
      </div>
        {working.length > 0 && (
          <section data-testid="for-you-working" className="max-h-[40%] shrink-0 overflow-y-auto border-t border-app-border px-1.5 pb-1">
            {heading(tr('board.forYou.group.working'), working.length)}
            <ul>{folded('working', working, SHOWN_WORKING).map((t) => <WorkingRows key={t.id} task={t} live={liveById.get(t.id)} locale={locale} onOpen={onOpenCard} />)}</ul>
            {more('working', working.length, folded('working', working, SHOWN_WORKING).length, SHOWN_WORKING, (n) => tr('board.forYou.moreWorking', { n }))}
          </section>
        )}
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
              locale={locale} narrow={narrow} phone={phone} onBack={narrow && !phone ? () => setChosen(null) : undefined} onOpenCard={onOpenCard} onAnswered={onAnswered} onLater={onLater} group={FOR_YOU_GROUPS.find((g) => groups[g].includes(current)) ?? null} onRefetch={onRefetch}
            />
          </div>
        ) : !narrow && <div className="flex min-w-0 flex-1 flex-col">{undoStrip}</div>}
      </div>
    </div>
  );
}
