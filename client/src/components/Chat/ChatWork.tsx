/**
 * THE WORK OF A CHAT, IN TWO SIZES (CHAT-WORK-01/02): one row over the
 * composer that says how the chat stands and counts what is going, and what it
 * opens, a panel on the right of a wide chat or a sheet over a narrow one. It
 * opens by hand only: work that starts or ends never moves the text.
 */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Activity, AlertTriangle, Archive, Bot, ChevronDown, ChevronUp, Clock, FileDiff, PanelRight, Play, Server, Target, X, type LucideIcon } from 'lucide-react';
import type { CloseWait } from '../../../../shared/close-state';
import { useLocale, useT } from '../../hooks/useT';
import { STATUS_ICON, STATUS_INK, type StatusTone } from '../../lib/statusVisual';
import { CHAT_ROW_RISE_PROPERTY } from '../../lib/selectionStyles';
import { WORK_PANEL_WIDTH, type WorkLayout } from '../../lib/chatWorkLayout';
import type { OwnWait } from '../../state/chatOwnWaits';
import type { ChatWait } from '../../state/chatWaits';
import { standingOf, type Standing, type StandingKind } from '../../state/chatStanding';
import { useCloseState } from '../../state/closeStates';
import { useTopicLoading } from '../../state/signals';
import { useSharedNow } from '../../state/useSharedNow';
import { formatElapsedCompact, formatRunningFor } from '../../state/workLongevity';
import { Button, RowButton } from '../../ui/primitives/Button';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { Dialog } from '../Shared/Dialog';
import { requestArchive, waitText } from './closeWaits';

const LOOK: Record<StandingKind, { tone?: StatusTone; ground: string }> = {
  needsYou: { tone: 'wait', ground: 'border-amber-500/40 bg-amber-500/10' },
  onItsOwn: { tone: 'pending', ground: 'border-app-border/60 bg-app-hover/40' },
  finished: { tone: 'ok', ground: 'border-app-border/60 bg-app-hover/40' },
  stopped: { tone: 'danger', ground: 'border-app-border/60 bg-app-hover/40' },
};

export interface WorkCounts {
  agents: number; atWork: number; commands: number; servers: number; done: number; steps: number; files: number; questions: number;
  waits: readonly ChatWait[];
  /** A mail or a fact of this computer it waits for: they have their own words and their hour. */
  own: readonly OwnWait[];
  /** The question is whole on screen: the row does not repeat it. */
  questionInView: boolean;
  resuming: boolean;
  silentMs: number;
}

type Tr = ReturnType<typeof useT>;
const many = (tr: Tr, key: string, n: number) => tr(n === 1 ? `${key}One` : key, { n: String(n) });
const NO_WAITS: readonly CloseWait[] = [];

/** Why nobody is at work, for the waits whose own words would not say it. */
const STOPPED_WHY: Partial<Record<CloseWait['kind'], string>> = { unfinished: 'chat.standing.why.unfinished', answer: 'chat.standing.why.answer' };

/** Waits the row names; the panel has them all. */
const NAMED = 2;

interface Said { text: string; waits: readonly CloseWait[]; own?: OwnWait }

/** The row's words: the counts, with the waits that have no banner apart from the one of theirs to be named. */
type SaidCounts = WorkCounts & { named?: OwnWait };

/** Who is at work for this chat, or what its work waits for: said with a turn open too. */
function going(tr: Tr, c: SaidCounts): Said | null {
  const only = (text: string) => ({ text, waits: NO_WAITS });
  if (c.atWork) return only(many(tr, 'chat.standing.atWork', c.atWork));
  if (c.named) return { text: c.named.text, waits: NO_WAITS, own: c.named };
  if (c.waits.length) {
    const more = c.waits.length - NAMED;
    const shown = c.waits.slice(0, NAMED).map((w) => w.label).join(', ');
    const names = more > 0 ? `${shown} ${more === 1 ? tr('chat.closeWaitMoreOne') : tr('chat.closeWaitMore', { n: String(more) })}` : shown;
    return only(tr('chat.standing.waitsFor', { what: names }));
  }
  if (c.agents) return only(many(tr, 'chat.standing.agentsWait', c.agents));
  if (c.commands) return only(many(tr, 'chat.standing.commands', c.commands));
  return c.resuming ? only(tr('chat.standing.resuming')) : null;
}

/** What is going on or what is needed, as one sentence: never the title of the goal. */
function sentence(tr: Tr, locale: string, standing: Standing, c: SaidCounts): Said {
  const only = (text: string) => ({ text, waits: NO_WAITS });
  switch (standing.kind) {
    case 'needsYou': {
      const people = standing.waits.filter((w) => w.kind === 'person');
      if (people.length < standing.waits.length || c.questions) return only(many(tr, 'chat.standing.questions', Math.max(1, c.questions)));
      return only(tr('chat.standing.waitsFor', { what: people.map((w) => waitText(w, tr, locale)).join(', ') }));
    }
    case 'onItsOwn':
      if (standing.waits.length && standing.waits.every((w) => w.kind === 'parent')) return going(tr, c) ?? only(tr('chat.standing.parent', { name: waitText(standing.waits[0]!, tr, locale) }));
      return going(tr, c) ?? (standing.waits.length ? { text: tr('chat.closeWaiting'), waits: standing.waits } : only(tr('chat.standing.background')));
    case 'stopped': {
      const w = standing.waits.find((x) => x.kind !== 'goal');
      const key = w && STOPPED_WHY[w.kind];
      return only(tr('chat.standing.stoppedFor', { why: !w ? tr('chat.standing.nobody') : key ? tr(key) : tr('chat.standing.why.waits', { what: waitText(w, tr, locale) }) }));
    }
    default: return only(tr(`chat.standing.${standing.kind}`));
  }
}

const TOUCH = 'coarse:min-h-11 coarse:min-w-11';
/**
 * The place the row always keeps: a breath, not a hole. The row stands on it and
 * rises over the air the transcript ends with (`CHAT_BOTTOM_GUTTER_PX`), so it
 * comes and goes without changing the block's height, which is what would move
 * the text.
 */
const PLACE = 'yields-to-keyboard relative mx-2 h-2 coarse:h-3';
/** Under a plan to approve, or a greeting, there is no air to rise over: the row takes its height. */
const IN_FLOW = 'yields-to-keyboard relative mx-2 mb-1 h-8 coarse:h-11';
/** Something to open and nothing to say: the way in alone, with no row drawn around it. */
const QUIET: { tone?: StatusTone; ground: string } = { ground: 'border-transparent' };
/** The pointer on the way in lights the whole row, so the row never shows two grounds. */
const LIT = 'pointer-fine:has-[>[data-row-way]:hover]:bg-app-hover';
const LIT_ASKING = 'pointer-fine:has-[>[data-row-way]:hover]:bg-amber-500/20';

/** Tells what floats at the transcript's foot how far the row rises over its place, while it is drawn. */
function useRowRise(drawn: boolean) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const chat = place.current?.closest<HTMLElement>('[data-chat-topic-id]');
    const row = place.current?.firstElementChild;
    if (!drawn || !chat || !row) return;
    chat.style.setProperty(CHAT_ROW_RISE_PROPERTY, `${Math.max(0, Math.round(row.getBoundingClientRect().height - place.current!.getBoundingClientRect().height))}px`);
    return () => { chat.style.removeProperty(CHAT_ROW_RISE_PROPERTY); };
  }, [drawn]);
  return place;
}

export function ChatWorkRow({ topicId, counts, hasContent, inFlow = false, open, mode, onToggle, onAnswer, onResume }: {
  topicId: string; counts: WorkCounts; /** The panel has something in it. */ hasContent: boolean; /** Something else stands right over it. */ inFlow?: boolean; open: boolean; mode: WorkLayout['mode']; onToggle: () => void; onAnswer: () => void; onResume: () => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const state = useCloseState(topicId);
  const turnOpen = useTopicLoading(topicId);
  // The banner's reading speaks for its kinds: the same wait is not told again by the background list.
  const others = counts.waits.filter((w) => !counts.own.some((o) => o.kind === w.kind));
  const live = counts.own.filter((w) => !w.expired);
  const waiting = others.length + live.length;
  const busy = counts.agents + waiting + counts.commands > 0 || counts.resuming;
  const standing = standingOf(state, turnOpen, busy, counts.questionInView);
  // With a turn open the chat's own line says what it does: here only who else is at work.
  const told: SaidCounts = { ...counts, waits: others, named: live[0] };
  const lapsed = counts.own.find((w) => w.expired);
  const said: Said | null = standing ? sentence(tr, locale, standing, told)
    : busy ? going(tr, told)
    // A wait that ran out with nothing else to say: the mail did not come.
    : lapsed && !turnOpen ? { text: lapsed.text, waits: NO_WAITS, own: lapsed } : null;
  const agentsSaid = !!said && standing?.kind !== 'needsYou' && counts.agents > 0 && (counts.atWork > 0 || !waiting);
  // How many waits the words name: what is left is counted.
  const named = !said || standing?.kind === 'needsYou' || counts.atWork ? 0 : said.own ? (said.own.expired ? 0 : 1) : others.length;
  const unsaid = waiting - named;
  // Open, the counts are in the panel beside: the row says only how the chat stands.
  const chips: { id: string; icon: LucideIcon; text: string; name: string }[] = open ? [] : [
    ...(counts.agents && !agentsSaid ? [{ id: 'agents', icon: Bot, text: String(counts.agents), name: tr(counts.agents === 1 ? 'chat.work.agent' : 'chat.work.agents') }] : []),
    ...(unsaid > 0 ? [{ id: 'waits', icon: Clock, text: String(unsaid), name: tr(unsaid === 1 ? 'chat.work.wait' : 'chat.work.waits') }] : []),
    ...(counts.servers ? [{ id: 'servers', icon: Server, text: String(counts.servers), name: tr('chat.work.servers') }] : []),
    ...(counts.steps ? [{ id: 'plan', icon: Target, text: tr('chat.work.of', { done: String(counts.done), total: String(counts.steps) }), name: tr('chat.work.steps') }] : []),
    ...(counts.files ? [{ id: 'files', icon: FileDiff, text: String(counts.files), name: tr('chat.work.files') }] : []),
  ];
  const drawn = !!said || hasContent;
  const place = useRowRise(drawn);
  // Nothing to say and nothing to open: nothing is drawn.
  if (!drawn && inFlow) return null;
  if (!drawn) return <div ref={place} data-testid="chat-work-row" data-empty="" aria-hidden="true" className={PLACE} />;
  const look = standing ? LOOK[standing.kind] : said ? LOOK.onItsOwn : QUIET;
  const Icon = look.tone && STATUS_ICON[look.tone];
  const Toggle = mode === 'panel' ? PanelRight : open ? ChevronDown : ChevronUp;
  const way = tr(open ? 'chat.work.hide' : 'chat.work.show');
  return (
    <div ref={place} data-testid="chat-work-place" className={inFlow ? IN_FLOW : PLACE}>
    {/* Opaque: it stands over the last lines of whoever reads further up. */}
    <div data-testid="chat-work-row" data-standing={standing?.kind} data-stale={counts.silentMs > 0 || undefined} className={`absolute bottom-0 right-0 rounded-lg bg-surface ${said ? 'left-0' : ''}`}>
    <div className={`flex h-8 items-center gap-1 rounded-lg border pl-2.5 pr-1 text-compact text-app-text coarse:h-11 ${look.ground} ${standing?.kind === 'needsYou' ? LIT_ASKING : LIT}`}>
      {busy && standing?.kind !== 'needsYou'
        ? <span data-loader-state={counts.atWork ? 'working' : 'pending'} className="mr-1 flex shrink-0"><SparkLoader size={13} state={counts.atWork ? 'working' : 'pending'} /></span>
        : standing && Icon && look.tone && <Icon size={13} aria-hidden="true" className={`mr-1 shrink-0 ${STATUS_INK[look.tone]}`} />}
      {said?.own ? <OwnWaitSaid wait={said.own} /> : (
        <span data-testid="chat-standing" className={`min-w-0 truncate ${standing?.kind === 'needsYou' ? `font-medium ${STATUS_INK.wait}` : ''}`}>
          {said?.text}
          {said?.waits.map((w, i) => <span key={w.key}>{i ? ', ' : ' '}<WaitName wait={w} text={waitText(w, tr, locale)} /></span>)}
        </span>
      )}
      {counts.silentMs > 0 && <span data-testid="chat-work-silent" className={`shrink-0 text-mini tabular-nums ${STATUS_INK.wait}`}>{tr('chat.background.stale', { t: formatElapsedCompact(counts.silentMs) })}</span>}
      {/* The rest of the row is the way in, apart from the words: those can hold links. */}
      {hasContent && <RowButton data-testid="chat-work-toggle" data-row-way="" aria-expanded={open} title={way} aria-label={[way, ...chips.map((c) => `${c.text} ${c.name}`)].join(', ')} onClick={onToggle}
        className="flex h-full min-w-11 flex-1 items-center justify-end gap-3 rounded-md pl-2 text-app-text-secondary hover:bg-transparent!">
        {chips.map((c) => (
          <span key={c.id} data-testid={`chat-work-${c.id}`} className="flex shrink-0 items-center gap-1 tabular-nums"><c.icon size={12} aria-hidden="true" /><span className="text-app-text">{c.text}</span></span>
        ))}
        <span className={`flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-md ${open && mode === 'panel' ? 'bg-app-hover text-app-text' : ''}`}><Toggle size={14} aria-hidden="true" /></span>
      </RowButton>}
      {!hasContent && <span className="flex-1" />}
      {standing?.kind === 'needsYou' && <Button size="compact" testId="chat-standing-answer" className={TOUCH} onClick={onAnswer}>{tr('chat.standing.answer')}</Button>}
      {standing?.kind === 'stopped' && <Button size="compact" variant="outline" icon={Play} testId="chat-standing-resume" className={TOUCH} onClick={onResume}>{tr('chat.standing.resume')}</Button>}
      {standing?.kind === 'finished' && <Button size="compact" variant="outline" icon={Archive} testId="chat-standing-archive" className={TOUCH} onClick={() => requestArchive({ topicId })}>{tr('chat.standing.archive')}</Button>}
      {standing?.kind === 'onItsOwn' && state?.handoff && (
        <Button size="compact" variant="ghost" icon={Archive} testId="chat-standing-handoff" className={`max-w-[55%] ${TOUCH}`} title={tr('chat.closeHandoff', { name: state.handoff.name })} onClick={() => requestArchive({ topicId, handoffTo: state.handoff! })}>
          <span className="min-w-0 truncate">{tr('chat.closeHandoff', { name: state.handoff.name })}</span>
        </Button>
      )}
    </div>
    </div>
    </div>
  );
}

/** Who or what is waited for, cut when it must be, and until when, whole. */
function OwnWaitSaid({ wait }: { wait: OwnWait }) {
  return (
    <span data-testid="chat-standing" title={`${wait.text}, ${wait.until}`} className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate">{wait.text}</span>
      {wait.trouble && <AlertTriangle size={13} role="img" aria-label={wait.trouble} className={`shrink-0 ${STATUS_INK.wait}`} />}
      <span data-testid="chat-standing-until" className="shrink-0 whitespace-nowrap text-app-text-secondary">{wait.until}</span>
    </span>
  );
}

/** A pull request opens on GitHub; anything else is its words. */
function WaitName({ wait, text }: { wait: CloseWait; text: string }) {
  if (wait.kind !== 'pr' || !wait.repo || !wait.prNumber) return <>{text}</>;
  return <a href={`https://github.com/${wait.repo}/pull/${wait.prNumber}`} target="_blank" rel="noreferrer" className="text-primary hover:underline">{text}</a>;
}

/** A mail and a fact of this machine have rows of their own in the panel, with their way out. */
const OWN_BANNER = new Set(['mail', 'local']);

export function WaitRows({ waits, silentMs }: { waits: readonly ChatWait[]; silentMs: number }) {
  const tr = useT();
  const now = useSharedNow();
  const rows = waits.filter((w) => !OWN_BANNER.has(w.kind));
  if (!rows.length) return null;
  return (
    <section data-testid="chat-work-waits">
      <h3 className="flex items-center gap-1.5 px-2.5 pb-1 text-mini text-app-text-secondary">
        <Clock size={12} aria-hidden="true" />{tr('chat.work.background')} <span className="text-app-text">{rows.length}</span>
        {silentMs > 0 && <span data-testid="chat-work-stale" className={`ml-auto tabular-nums ${STATUS_INK.wait}`}>{tr('chat.background.stale', { t: formatElapsedCompact(silentMs) })}</span>}
      </h3>
      {rows.map((w) => (
        <div key={w.key} data-testid="chat-work-wait" data-type={w.kind} className="flex min-w-0 items-start gap-1.5 px-2.5 py-1 text-mini">
          <span data-loader-state="pending" className="mt-0.5 flex shrink-0"><SparkLoader size={12} state="pending" /></span>
          <span className="min-w-0 flex-1 break-words text-app-text">
            {w.kind === 'monitor' && <Activity className="mr-1 inline h-3 w-3 align-[-1px] text-app-text-secondary" role="img" aria-label={tr('chat.background.monitor')} />}
            {w.label}{w.count > 1 && <span className="text-app-text-muted"> ×{w.count}</span>}
          </span>
          {w.since !== undefined && <span data-testid="chat-work-wait-time" className="shrink-0 tabular-nums text-app-text-secondary">{formatRunningFor(Math.max(0, now - w.since))}</span>}
        </div>
      ))}
    </section>
  );
}

/** The panel of a wide chat, or the sheet of a narrow one: same content. */
export function ChatWorkSurface({ topicId, layout, onClose, children }: { topicId: string; layout: WorkLayout; onClose: () => void; children: ReactNode }) {
  const tr = useT();
  // What is opened from the sheet still belongs to this chat (`lib/openLink`).
  const body = <div data-chat-topic-id={topicId} className="work-flat min-h-0 flex-1 overflow-y-auto overscroll-contain py-2">{children}</div>;
  if (layout.mode === 'panel') {
    return (
      <aside data-testid="chat-work-panel" aria-label={tr('chat.work.title')} style={{ width: WORK_PANEL_WIDTH, right: layout.right }}
        className="absolute bottom-3 top-3 z-20 flex flex-col rounded-xl border border-app-border/60 bg-surface">
        <header className="flex items-center justify-between pl-2.5 pr-1 pt-1 text-mini text-app-text-secondary">
          {tr('chat.work.title')}
          <Button variant="ghost" testId="chat-work-close" title={tr('chat.work.close')} label={tr('chat.work.close')} onClick={onClose} className={TOUCH}><X size={14} aria-hidden="true" /></Button>
        </header>
        {body}
      </aside>
    );
  }
  return <Dialog sheet title={tr('chat.work.title')} onClose={onClose} testId="chat-work-sheet">{body}</Dialog>;
}
