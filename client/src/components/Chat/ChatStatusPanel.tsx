/**
 * WHAT THE CHAT IS DOING, OR WHAT IT WAITS FOR, IN ONE PLACE (CHAT-WORK-02).
 *
 * One panel over the field, in sight wherever the reader is. The first row is the
 * chat's own state, one at a time: the turn, else what it waits for. The second,
 * quieter, is who works beside it, and is there only when somebody does. Nothing
 * in the transcript says it again.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Archive, Bot, ChevronDown, ChevronUp, Clock, FileDiff, Globe, PanelRight, Play, Server, Target, type LucideIcon } from 'lucide-react';
import type { CloseState, CloseWait } from '../../../../shared/close-state';
import { useLocale, useT } from '../../hooks/useT';
import type { WorkLayout } from '../../lib/chatWorkLayout';
import { CHAT_ROW_RISE_PROPERTY, CHAT_STATUS_CUT_PROPERTY } from '../../lib/selectionStyles';
import { STATUS_ICON, STATUS_INK, type StatusTone } from '../../lib/statusVisual';
import { useTopicAction } from '../../state/agentActionHooks';
import type { OwnWait } from '../../state/chatOwnWaits';
import { standingOf, type StandingKind } from '../../state/chatStanding';
import type { ChatWait } from '../../state/chatWaits';
import { useCloseState } from '../../state/closeStates';
import { noticeActions, noticeSitsInChat, useNotices } from '../../state/notices';
import { useTopicLoading } from '../../state/signals';
import { openUnattendedPage, type UnattendedPage } from '../../state/unattendedPages';
import { useSharedNow } from '../../state/useSharedNow';
import { formatElapsedCompact, formatRunningFor } from '../../state/workLongevity';
import type { WSMessage } from '../../types';
import { Button, RowButton, TextButton } from '../../ui/primitives/Button';
import { loaderActivityForAction } from '../Layout/loaderState';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { SystemNoticeBar } from '../System/SystemNoticeBar';
import { isToday, requestArchive, waitText, waitTime } from './closeWaits';
import { TurnTime, TurnUsage } from './TurnFigures';
import type { TurnNow } from './turnNow';
import { overComposer } from './useComposerDock';
import { useTurnPulse } from './useTurnPulse';

export interface WorkCounts {
  agents: number; atWork: number; commands: number; servers: number; done: number; steps: number; files: number; questions: number;
  /** Who works beside the chat, by name, and since when the oldest does. */
  agentNames: readonly string[]; commandNames: readonly string[]; agentsSince?: number;
  waits: readonly ChatWait[];
  /** A mail or a fact of this computer it waits for: they have their own words and their hour. */
  own: readonly OwnWait[];
  /** Pages its agents use that no window shows. */
  pages: readonly UnattendedPage[];
  /** The question is whole on screen: the way to it is not offered. */
  questionInView: boolean;
  resuming: boolean;
  silentMs: number;
}

type Tr = ReturnType<typeof useT>;
const many = (tr: Tr, key: string, n: number) => tr(n === 1 ? `${key}One` : key, { n: String(n) });

/** Why nobody is at work, for the waits whose own words would not say it. */
const STOPPED_WHY: Partial<Record<CloseWait['kind'], string>> = { unfinished: 'chat.standing.why.unfinished' };

/** Waits the first row names; the list behind the panel has them all. */
const NAMED = 2;

/** The chat's own state, with no turn open. */
interface Said {
  kind: StandingKind;
  text: string;
  links?: readonly CloseWait[];
  /** Until when, or since when (ms): never both. */
  until?: string;
  since?: number;
  trouble?: string;
  /** Nobody is at work on it: a card moved by hand, a page left open. The moving squares would say somebody is. */
  still?: boolean;
  /** What this sentence already names is not named again beside it. */
  names?: 'agents' | 'own' | 'waits';
}

function listed(tr: Tr, waits: readonly ChatWait[]): string {
  const more = waits.length - NAMED;
  const shown = waits.slice(0, NAMED).map((w) => w.label).join(', ');
  return more > 0 ? `${shown} ${more === 1 ? tr('chat.closeWaitMoreOne') : tr('chat.closeWaitMore', { n: String(more) })}` : shown;
}

/** What the chat waits for, from the most telling fact on record. With none, «Waiting» and no guess. */
function waitsFor(tr: Tr, locale: string, c: WorkCounts, others: readonly ChatWait[], settling: readonly CloseWait[]): Said {
  const kind = 'onItsOwn' as const;
  if (c.atWork) {
    const only = c.atWork === 1 && c.agentNames.length === 1 ? c.agentNames[0] : undefined;
    return { kind, text: only ? tr('chat.now.agentNamed', { name: only }) : tr('chat.now.agents', { n: String(c.atWork) }), ...(c.agentsSince ? { since: c.agentsSince } : {}), ...(only ? { names: 'agents' as const } : {}) };
  }
  const own = c.own.find((w) => !w.expired);
  if (own) return { kind, text: own.text, until: own.until, names: 'own', ...(own.trouble ? { trouble: own.trouble } : {}) };
  if (others.length) {
    const since = Math.min(...others.map((w) => w.since ?? Infinity));
    return { kind, text: tr('chat.standing.waitsFor', { what: listed(tr, others) }), names: 'waits', ...(Number.isFinite(since) ? { since } : {}) };
  }
  if (c.agents) return { kind, text: many(tr, 'chat.standing.agentsWait', c.agents) };
  if (c.commands) return { kind, text: many(tr, 'chat.standing.commands', c.commands) };
  if (c.resuming) return { kind, text: tr('chat.standing.resuming') };
  const hour = settling.length === 1 && settling[0]!.kind === 'time' ? settling[0]!.at : undefined;
  if (hour) return { kind, text: tr(isToday(hour) ? 'chat.now.resumesAt' : 'chat.now.resumesOn', { at: waitTime(hour, locale) }) };
  return settling.length ? { kind, text: tr('chat.closeWaiting'), links: settling } : { kind, text: tr('chat.now.waits') };
}

/** How a chat with no turn open stands, as one sentence; null at rest. */
function saidOf(tr: Tr, locale: string, state: CloseState | null | undefined, c: WorkCounts, others: readonly ChatWait[]): Said | null {
  const busy = c.agents + others.length + c.commands > 0 || c.own.some((w) => !w.expired) || c.resuming;
  const standing = standingOf(state, false, busy);
  if (standing?.kind === 'needsYou') {
    const people = standing.waits.filter((w) => w.kind === 'person');
    const asked = people.length < standing.waits.length || c.questions > 0;
    return { kind: 'needsYou', text: asked ? many(tr, 'chat.standing.questions', Math.max(1, c.questions)) : tr('chat.standing.waitsFor', { what: people.map((w) => waitText(w, tr, locale)).join(', ') }) };
  }
  if (standing?.kind === 'onItsOwn' || busy) return { ...waitsFor(tr, locale, c, others, standing?.waits ?? []), still: !busy };
  if (standing?.kind === 'stopped') {
    const w = standing.waits.find((x) => x.kind !== 'goal');
    // The field already says it, with «Try again» (`ChatInput`).
    if (w?.kind === 'answer') return null;
    const key = w && STOPPED_WHY[w.kind];
    return { kind: 'stopped', text: tr('chat.standing.stoppedFor', { why: !w ? tr('chat.standing.nobody') : key ? tr(key) : tr('chat.standing.why.waits', { what: waitText(w, tr, locale) }) }) };
  }
  if (standing) return { kind: 'finished', text: tr('chat.standing.finished') };
  // A wait that ran out with nothing else to say: the mail did not come.
  const lapsed = c.own.find((w) => w.expired);
  return lapsed ? { kind: 'onItsOwn', text: lapsed.text, until: lapsed.until, names: 'own', still: true } : null;
}

const SIGN: Partial<Record<StandingKind, StatusTone>> = { needsYou: 'wait', finished: 'ok', stopped: 'danger' };
const TOUCH = 'coarse:min-h-11 coarse:min-w-11';
/**
 * The place the panel always keeps: a breath, not a hole. It stands on it and
 * rises over the air the transcript ends with (`CHAT_BOTTOM_GUTTER_PX`, as much as
 * its two rows need), so it comes, goes and takes a second row without changing
 * the block's height, which is what would move the text.
 */
const PLACE = 'yields-to-keyboard relative mx-2 h-2 coarse:h-3';
/** Under a plan to approve, or a greeting, there is no air to rise over: the panel takes its height. */
const inFlowPlace = (two: boolean) => `yields-to-keyboard relative mx-2 ${two ? 'h-12' : 'h-8 coarse:h-11'}`;

/** Tells what floats at the transcript's foot how far the panel rises over its place. `shape` names what changes its height. */
function useRowRise(shape: string) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const chat = place.current?.closest<HTMLElement>('[data-chat-topic-id]');
    const row = place.current?.firstElementChild;
    if (!shape || !chat || !row) return;
    const measure = () => {
      const rise = Math.max(0, Math.round(row.getBoundingClientRect().height - place.current!.getBoundingClientRect().height));
      chat.style.setProperty(CHAT_ROW_RISE_PROPERTY, `${rise}px`);
      chat.style.setProperty(CHAT_STATUS_CUT_PROPERTY, overComposer(rise));
    };
    measure();
    // A phone on its side hides the line while its keyboard is up (`.yields-to-keyboard`): nothing to end above then.
    const resized = new ResizeObserver(measure);
    resized.observe(row);
    return () => {
      resized.disconnect();
      chat.style.removeProperty(CHAT_ROW_RISE_PROPERTY);
      chat.style.removeProperty(CHAT_STATUS_CUT_PROPERTY);
    };
  }, [shape]);
  return place;
}

/** A turn the server has open and this window does not show. One that ended here is over: the server's list, read a moment earlier, still names it. */
function useServerTurn(topicId: string, here: boolean): boolean {
  const listed = useTopicLoading(topicId);
  const [seen, setSeen] = useState({ here, ended: false });
  const ended = listed && !here && (seen.here || seen.ended);
  if (seen.here !== here || seen.ended !== ended) setSeen({ here, ended });
  return listed && !here && !ended;
}

export function ChatStatusPanel({ topicId, sessionKey, provider, turn, onMessage, counts, hasContent, noticeSeat = false, inFlow = false, open, mode, onToggle, onAnswer, onResume }: {
  topicId: string; sessionKey: string; provider?: string | null;
  /** The running turn; null with none open. */
  turn: TurnNow | null;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  counts: WorkCounts; /** There is something behind the panel to open. */ hasContent: boolean; /** The chat in front of a phone: the system's notice goes in here. */ noticeSeat?: boolean; /** Something else stands right over it. */ inFlow?: boolean; open: boolean; mode: WorkLayout['mode']; onToggle: () => void; onAnswer: () => void; onResume: () => void;
}) {
  const tr = useT();
  const locale = useLocale();
  const state = useCloseState(topicId);
  // A turn another window started has no row here yet: it is still a turn.
  const elsewhere = useServerTurn(topicId, !!turn);
  const running = !!turn || elsewhere;
  // The banner's reading speaks for its kinds: the same wait is not told again by the background list.
  const others = counts.waits.filter((w) => !counts.own.some((o) => o.kind === w.kind));
  const own = counts.own.filter((w) => !w.expired);
  // At rest with a page of its agent still open: it keeps the computer awake, so it is said (NATDEL-06).
  const said: Said | null = running ? null : saidOf(tr, locale, state, counts, others)
    ?? (counts.pages.length > 0 ? { kind: 'onItsOwn', text: tr('chat.now.pageOpen'), still: true } : null);
  const asks = turn?.asks || said?.kind === 'needsYou';
  /** Asked without stopping the turn: said beside it, and only where the question is out of sight. */
  const asksBeside = running && !turn?.asks && counts.questions > 0 && !counts.questionInView;

  const beside = [
    ...(said?.names === 'agents' ? [] : counts.agentNames),
    ...(said?.names === 'own' ? own.slice(1) : own).map((w) => w.text),
    ...(said?.names === 'waits' ? [] : others.map((w) => w.label)),
    ...counts.commandNames,
  ];
  const two = (running || !!said) && (beside.length > 0 || counts.pages.length > 0 || asksBeside);
  const saysAgents = !!said && said.kind === 'onItsOwn' && counts.atWork > 0;
  const unsaid = others.length + own.length - (said?.names === 'waits' ? others.length : said?.names === 'own' ? 1 : 0);
  // Open, the counts are in the panel beside: here only how the chat stands.
  const chips: { id: string; icon: LucideIcon; text: string; name: string }[] = open ? [] : [
    ...(counts.agents && !saysAgents ? [{ id: 'agents', icon: Bot, text: String(counts.agents), name: tr(counts.agents === 1 ? 'chat.work.agent' : 'chat.work.agents') }] : []),
    ...(unsaid > 0 ? [{ id: 'waits', icon: Clock, text: String(unsaid), name: tr(unsaid === 1 ? 'chat.work.wait' : 'chat.work.waits') }] : []),
    ...(counts.servers ? [{ id: 'servers', icon: Server, text: String(counts.servers), name: tr('chat.work.servers') }] : []),
    ...(counts.steps ? [{ id: 'plan', icon: Target, text: tr('chat.work.of', { done: String(counts.done), total: String(counts.steps) }), name: tr('chat.work.steps') }] : []),
    ...(counts.files ? [{ id: 'files', icon: FileDiff, text: String(counts.files), name: tr('chat.work.files') }] : []),
  ];
  const drawn = running || !!said || hasContent;
  // On the phone the system's notice would stand on this panel: it sits in it, as a sign.
  const notices = useNotices((n) => n.entries.length > 0);
  const seated = useNotices(noticeSitsInChat);
  useLayoutEffect(() => {
    if (!noticeSeat || !drawn) return;
    noticeActions.setInChat(true);
    return () => noticeActions.setInChat(false);
  }, [noticeSeat, drawn]);
  const sign = noticeSeat && drawn && seated && notices;
  const place = useRowRise(drawn ? `${two ? 'two' : 'one'}${inFlow ? ' in flow' : ''}` : '');
  // Nothing to say and nothing to open: nothing is drawn.
  if (!drawn && inFlow) return null;
  if (!drawn) return <div ref={place} data-testid="chat-work-place" aria-hidden="true" className={PLACE} />;

  const Toggle = mode === 'sheet' ? (open ? ChevronDown : ChevronUp) : PanelRight;
  const way = tr(open ? 'chat.work.hide' : 'chat.work.show');
  const speaks = running || !!said;
  const figures = (chips.length > 0 || sign) && (
    <span className="ml-auto flex shrink-0 items-center gap-3 pl-2 text-mini text-app-text-secondary">
      {chips.map((c) => (
        <span key={c.id} data-testid={`chat-work-${c.id}`} className="flex items-center gap-1 tabular-nums"><c.icon size={12} aria-hidden="true" /><span className="text-app-text">{c.text}</span></span>
      ))}
      {sign && <span className="pointer-events-auto -ml-1.5 -mr-1.5 flex"><SystemNoticeBar sign /></span>}
    </span>
  );
  return (
    <div ref={place} data-testid="chat-work-place" data-quiet={speaks ? undefined : ''} className={inFlow ? inFlowPlace(two) : PLACE}>
      {/* No ground and no edge: it is a line of the chat, and the text ends above it (`CHAT_STATUS_CUT_PROPERTY`). */}
      <div data-testid="chat-work-row" data-rows={two ? 2 : 1} data-standing={running ? 'working' : said?.kind} data-stale={counts.silentMs > 0 || undefined} className={`absolute bottom-0 right-0 ${speaks ? 'left-0' : ''}`}>
        <div className={`group/work ${speaks ? '@container' : ''} relative flex items-center gap-1 pr-1 text-compact text-app-text ${two ? 'h-12' : 'h-8 coarse:h-11'}`}>
          {/* The whole panel is the way in, under the words: those can hold links and buttons of their own. */}
          {hasContent && <RowButton data-testid="chat-work-toggle" aria-expanded={open} title={way} aria-label={[way, ...chips.map((c) => `${c.text} ${c.name}`)].join(', ')} onClick={onToggle} className="absolute inset-0 rounded-lg hover:bg-transparent!" />}
          <div className={`pointer-events-none relative flex min-w-0 flex-1 flex-col justify-center gap-0.5 pl-2 max-md:pl-0 ${speaks ? '' : 'items-end'}`}>
            {speaks && (
              <div className="flex h-4.5 min-w-0 items-center gap-2">
                {turn || elsewhere
                  ? <TurnRow topicId={topicId} sessionKey={sessionKey} turn={turn} provider={provider} onMessage={onMessage} />
                  : said && <SaidRow said={said} counts={counts} />}
                {!two && figures}
              </div>
            )}
            {two && (
              <div data-testid="chat-work-beside" className="flex h-4 min-w-0 items-center gap-1.5 pl-5.25 text-mini text-app-text-secondary">
                {asksBeside && <span data-testid="chat-work-asks" className={`shrink-0 font-medium ${STATUS_INK.wait}`}>{many(tr, 'chat.standing.questions', counts.questions)}</span>}
                {beside.length > 0 && <Names names={beside} />}
                {counts.pages.slice(0, 1).map((p) => <PageInUse key={p.contextId} page={p} more={counts.pages.length - 1} />)}
                {figures}
              </div>
            )}
            {!speaks && figures}
          </div>
          {(asks || asksBeside) && !counts.questionInView && <Button size="compact" testId="chat-standing-answer" className={`relative ${TOUCH}`} onClick={onAnswer}>{tr('chat.standing.answer')}</Button>}
          {said?.kind === 'stopped' && <Button size="compact" variant="outline" icon={Play} testId="chat-standing-resume" className={`relative ${TOUCH}`} onClick={onResume}>{tr('chat.standing.resume')}</Button>}
          {said?.kind === 'finished' && <Button size="compact" variant="outline" icon={Archive} testId="chat-standing-archive" className={`relative ${TOUCH}`} onClick={() => requestArchive({ topicId })}>{tr('chat.standing.archive')}</Button>}
          {said?.kind === 'onItsOwn' && state?.handoff && (
            <Button size="compact" variant="ghost" icon={Archive} testId="chat-standing-handoff" className={`relative max-w-[55%] ${TOUCH}`} title={tr('chat.closeHandoff', { name: state.handoff.name })} onClick={() => requestArchive({ topicId, handoffTo: state.handoff! })}>
              <span className="min-w-0 truncate">{tr('chat.closeHandoff', { name: state.handoff.name })}</span>
            </Button>
          )}
          {hasContent && <span aria-hidden="true" className={`pointer-events-none relative flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-md text-app-text-secondary group-hover/work:text-app-text ${open && mode !== 'sheet' ? 'bg-app-hover text-app-text' : ''}`}><Toggle size={14} /></span>}
        </div>
      </div>
    </div>
  );
}

/** The turn: what it does, for how long, and quietly how much. */
function TurnRow({ topicId, sessionKey, turn, provider, onMessage }: { topicId: string; sessionKey: string; turn: TurnNow | null; provider?: string | null; onMessage?: (handler: (msg: WSMessage) => void) => () => void }) {
  const tr = useT();
  const action = useTopicAction(topicId);
  const pulse = useTurnPulse(sessionKey, turn?.since, onMessage);
  // The person's answer outranks a slow stream: with a question open, no tokens is how it should be.
  const how = turn?.asks ? 'waiting' : pulse.retry ? 'retry' : pulse.slow ? 'slow' : 'working';
  const words = how === 'waiting' ? tr('chat.standing.questionsOne')
    : how === 'retry' ? tr('turn.retrying', { n: pulse.retry!.attempt + 1, max: pulse.retry!.maxAttempts })
    : how === 'slow' ? tr('turn.slow')
    : turn?.doing ?? tr('chat.now.thinks');
  const pending = how === 'slow' || how === 'retry' || (how === 'working' && action === 'wait');
  return (
    <>
      <span
        data-testid="chat-streaming-indicator" role="status" aria-label={words}
        data-slow={how === 'slow' || undefined} data-retry={how === 'retry' || undefined} data-waiting={how === 'waiting' || undefined}
        className="flex min-w-0 items-center gap-2"
      >
        <SparkLoader size={13} className="shrink-0" state={how === 'waiting' ? 'waiting' : pending ? 'pending' : 'working'} activity={how === 'waiting' || pending ? undefined : loaderActivityForAction(action)} />
        <span data-testid={turn?.tool && how === 'working' ? 'turn-running-tool' : 'turn-phrase'} title={words} className={`min-w-0 truncate font-medium ${how === 'waiting' ? STATUS_INK.wait : ''}`}>{words}</span>
        <TurnTime since={turn?.since} asks={!!turn?.asks} />
      </span>
      {turn?.live && !turn.asks && <span className="ml-auto flex shrink-0 text-mini"><TurnUsage live={turn.live} pulse={pulse} provider={provider} /></span>}
    </>
  );
}

/** With no turn open: what is waited for, until when or since when, and how it ended. */
function SaidRow({ said, counts }: { said: Said; counts: WorkCounts }) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  const tone = SIGN[said.kind] ?? (said.still ? 'pending' : undefined);
  const Icon = tone && STATUS_ICON[tone];
  return (
    <>
      {Icon ? <Icon size={13} aria-hidden="true" className={`shrink-0 ${STATUS_INK[tone]}`} />
        : <span data-loader-state={counts.atWork ? 'working' : 'pending'} className="flex shrink-0"><SparkLoader size={13} state={counts.atWork ? 'working' : 'pending'} /></span>}
      <span data-testid="chat-standing" title={said.until ? `${said.text}, ${said.until}` : said.text} className="flex min-w-0 items-center gap-2">
        <span className={`min-w-0 truncate font-medium ${said.kind === 'needsYou' ? STATUS_INK.wait : ''}`}>
          {said.text}
          {said.links?.map((w, i) => <span key={w.key}>{i ? ', ' : ' '}<WaitName wait={w} text={waitText(w, tr, locale)} /></span>)}
        </span>
        {said.trouble && <AlertTriangle size={13} role="img" aria-label={said.trouble} className={`shrink-0 ${STATUS_INK.wait}`} />}
        {said.until && <span data-testid="chat-standing-until" className="shrink-0 whitespace-nowrap text-app-text-secondary">{said.until}</span>}
        {said.since !== undefined && !said.until && <span data-testid="chat-standing-since" className="shrink-0 whitespace-nowrap tabular-nums text-app-text-secondary">{formatRunningFor(Math.max(0, now - said.since))}</span>}
      </span>
      {counts.silentMs > 0 && <span data-testid="chat-work-silent" className={`shrink-0 text-mini tabular-nums ${STATUS_INK.wait}`}>{tr('chat.background.stale', { t: formatElapsedCompact(counts.silentMs) })}</span>}
    </>
  );
}

/** Who works beside the chat: cut to the room there is, and read to the end by sliding under the pointer. */
function Names({ names }: { names: readonly string[] }) {
  const tr = useT();
  const said = names.join(', ');
  return (
    <>
      <span className="shrink-0 text-app-text-muted @max-md:sr-only">{tr('chat.now.alongside')}</span>
      <span data-testid="chat-work-names" title={said} className="slides-to-end min-w-0"><span>{said}</span></span>
    </>
  );
}

function PageInUse({ page, more }: { page: UnattendedPage; more: number }): ReactNode {
  const tr = useT();
  return (
    <TextButton tone="quiet" data-testid="chat-work-page" title={tr('sidebar.backgroundPages.tip', { sites: page.site })} onClick={() => { void openUnattendedPage(page); }} className="pointer-events-auto flex min-w-0 max-w-1/2 shrink-0 items-center gap-1 font-normal!">
      <Globe size={12} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{tr('chat.now.usesSite', { site: page.site })}{more > 0 ? ` +${more}` : ''}</span>
    </TextButton>
  );
}

/** A pull request opens on GitHub; anything else is its words. */
function WaitName({ wait, text }: { wait: CloseWait; text: string }) {
  if (wait.kind !== 'pr' || !wait.repo || !wait.prNumber) return <>{text}</>;
  return <a href={`https://github.com/${wait.repo}/pull/${wait.prNumber}`} target="_blank" rel="noreferrer" className="pointer-events-auto text-primary hover:underline">{text}</a>;
}
