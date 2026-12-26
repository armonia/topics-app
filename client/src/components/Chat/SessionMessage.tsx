/**
 * THE ONE FORM OF A MESSAGE BETWEEN SESSIONS (CHAT-AGENTMSG-03).
 *
 * A row another session wrote, a sub-agent's result, an automation's notice, a
 * call that writes to another session, a comment an agent signed: chat, card
 * and task drawer draw them all with this and with nothing else
 * (`sessionMessageForm.test.ts` holds that). The header says the way, who, what
 * it is and when; under it the first three lines of the text, in the chat's own
 * type and with its markdown, so it is read without opening anything.
 *
 * Never the person's bubble: a bordered row, no prompt number, no place in the
 * list of the person's messages.
 */
import { createElement, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  Bot, CircleHelp, CircleOff, Clock, Copy, CornerDownRight, ExternalLink, Hash, Link as LinkIcon, MessageSquare, SquareKanban, type LucideIcon,
} from 'lucide-react';
import { useT, useLocale } from '../../hooks/useT';
import { useChatTopicId } from './chatTopicContext';
import { useDisclosureToggle } from './transcriptDisclosure';
import { observeLines } from './lineClamp';
import { foregroundSpawnResult, reasonText } from './subagentResult';
import { SCROLL_TO_MESSAGE_EVENT, peekScrollToMessage } from '../../state/scrollToMessage';
import { openPeer, usePeerNow, type PeerNow } from '../../state/sessionPeers';
import { createKeyedListeners } from '../../lib/keyedListeners';
import { CHANNEL_MARKS } from '../../lib/brandIcons';
import { getProjectLabel } from '../../lib/projectLabel';
import { stripMarkdown } from '../../lib/stripMarkdown';
import { friendlyModelLabel } from '../../lib/modelLabel';
import { STATUS_ICON, STATUS_INK } from '../../lib/statusVisual';
import { buildTabLinkForTarget } from '../../lib/tabLink';
import { buildTaskLink } from '../../lib/openTaskLink';
import { popOutTopic } from '../../lib/popOutTopic';
import { apiFetch } from '../../lib/shell/net';
import { chatApi } from '../../lib/api';
import { useCopyWithToast, useObjectMenu, type ObjectMenuEntry } from '../Shared/ObjectMenu';
import { SparkLoader } from '../Layout/StreamingIndicator';
import { ChatMarkdown } from '../ChatMarkdown';
import { MessageMarkdownContext } from './messageMarkdownContext';
import { MediaRenderer } from '../MediaBlocks';
import { extractMediaPaths } from '../messageMedia';
import type { SessionMessageEntry, SessionMessageStatus } from './sessionMessageEntry';
import { withoutFormulas } from '../../../../shared/session-message';
import type { MessageParty } from '../../../../shared/types';

const KIND_ICON: Record<MessageParty['kind'], LucideIcon> = {
  chat: MessageSquare, card: SquareKanban, channel: Hash, subagent: Bot, automation: Clock, unknown: CircleHelp,
};
/** The channel is the first half of the party's id (`channelParty`, server). */
const CHANNEL_ICON: Record<string, LucideIcon | undefined> = { whatsapp: CHANNEL_MARKS.WhatsApp, discord: CHANNEL_MARKS.Discord, telegram: CHANNEL_MARKS.Telegram };

function iconOf(party: MessageParty, now: PeerNow): LucideIcon {
  if (now.state === 'gone') return CircleOff;
  return (party.kind === 'channel' && CHANNEL_ICON[party.id?.split(':')[0] ?? '']) || KIND_ICON[party.kind];
}

/** Beyond this many in a row, the older ones wait behind «N more». */
const RUN_SHOWN_WHOLE = 4;
const RUN_TAIL = 3;

// What a person opened, by entry. Kept outside the rows: a row that scrolls out
// or a chat left and found again shows what it showed.
const opened = new Set<string>();
const openedListeners = createKeyedListeners<string>();
function useOpened(key: string): [boolean, (open: boolean) => void] {
  const subscribe = useCallback((fn: () => void) => openedListeners.subscribe(key, fn), [key]);
  const read = useCallback(() => opened.has(key), [key]);
  const set = useCallback((open: boolean) => {
    if (open) opened.add(key); else opened.delete(key);
    openedListeners.emit(key);
  }, [key]);
  return [useSyncExternalStore(subscribe, read, read), set];
}

function useTime(at: string | number | undefined): { short: string; full: string } | null {
  const locale = useLocale();
  return useMemo(() => {
    if (at === undefined) return null;
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return null;
    const time = d.toLocaleTimeString([locale], { hour: '2-digit', minute: '2-digit' });
    const today = d.toDateString() === new Date().toDateString();
    return { short: today ? time : `${d.toLocaleDateString([locale], { day: 'numeric', month: 'short' })} ${time}`, full: d.toLocaleString([locale]) };
  }, [at, locale]);
}

function nameOf(party: MessageParty, now: PeerNow, direction: 'from' | 'to', tr: ReturnType<typeof useT>): string {
  if (party.kind === 'unknown') return tr(direction === 'from' ? 'sessionMessage.unknown' : 'sessionMessage.unknownTo');
  return party.name ?? now.name ?? tr(`sessionMessage.untitled.${party.kind}`);
}

const PREVIEW_CHARS = 260;
/** The last words, from a whole word on. */
const tailOf = (text: string): string => (text.length <= PREVIEW_CHARS ? text : `…${text.slice(-PREVIEW_CHARS).replace(/^\S*\s/, '')}`);

/**
 * The hint on the other end's name: who it is and the words of its message, read
 * when the pointer or the focus first reaches the name. It is a `title`, drawn by
 * the app's one hint (`Shared/TooltipDelegate.tsx`).
 */
function usePeerPreview(party: MessageParty, now: PeerNow, name: string, entry: SessionMessageEntry): { title?: string; onPointerEnter?: () => void; onFocus?: () => void } {
  const tr = useT();
  const topicId = now.topicId ?? party.topicId;
  const from = entry.direction === 'from' ? entry.peerMessageId : undefined;
  const [source, setSource] = useState<{ text: string; at?: string } | null>(null);
  const asked = useRef<string | null>(null);
  const time = useTime(source?.at ?? entry.at);
  if (now.state === 'none') return {};
  const read = () => {
    const wanted = `${topicId}/${from}`;
    if (!from || !topicId || asked.current === wanted) return;
    asked.current = wanted;
    void apiFetch(`/api/topics/${encodeURIComponent(topicId)}/messages/${encodeURIComponent(from)}`)
      .then(async (r) => (r.ok ? (await r.json() as { message?: { content?: string; timestamp?: string } }).message : null))
      .then((m) => { if (m && asked.current === wanted) setSource({ text: m.content ?? '', at: m.timestamp }); })
      .catch(() => {});
  };
  const project = party.projectPath ?? now.projectPath;
  // The end of the turn that sent it: what it was saying when it wrote here.
  const words = source?.text.trim() ? tailOf(stripMarkdown(source.text)) : stripMarkdown(withoutFormulas(entry.text)).slice(0, PREVIEW_CHARS);
  const title = [
    [name, party.kind === 'unknown' ? '' : tr(`sessionMessage.kind.${party.kind}`), project && getProjectLabel(project), time?.short].filter(Boolean).join(' · '),
    words,
    tr(now.state === 'gone' ? 'sessionMessage.previewGone'
      : now.state === 'archived' ? 'sessionMessage.previewArchived'
        : from || entry.direction === 'to' ? 'sessionMessage.previewMessage' : 'sessionMessage.previewChat'),
  ].filter(Boolean).join('\n');
  return { title, onPointerEnter: read, onFocus: read };
}

function useOpenPeer(entry: SessionMessageEntry, party: MessageParty, now: PeerNow): (() => void) | null {
  const here = useChatTopicId();
  if (now.state === 'gone' || now.state === 'none') return null;
  return () => {
    void openPeer(party, now, entry.direction === 'from' && entry.peerMessageId
      ? { messageId: entry.peerMessageId }
      : entry.sent && here ? { sent: { from: here, ...entry.sent } } : {});
  };
}

/** Icon, way, name: who is at the other end, and the way there. */
function Peer({ entry, showWay = true }: { entry: SessionMessageEntry; showWay?: boolean }) {
  const tr = useT();
  const { party } = entry;
  const now = usePeerNow(party);
  const name = nameOf(party, now, entry.direction, tr);
  const open = useOpenPeer(entry, party, now);
  const preview = usePeerPreview(party, now, name, entry);
  const project = party.projectPath ?? now.projectPath;
  // Said in words; on a narrow row it takes the place of the project.
  const elsewhere = now.state === 'archived' || now.state === 'gone';
  return (
    <>
      {createElement(iconOf(party, now), { size: 13, className: 'flex-shrink-0 text-app-text-muted', 'aria-hidden': true })}
      {showWay && <span className="flex-shrink-0 text-app-text-muted">{tr(`sessionMessage.${entry.direction}`)}</span>}
      {open
        ? <button
            type="button"
            data-testid="session-message-open"
            {...preview}
            // The composer of the pane being left takes the focus a moment after its first click, unless a
            // control holds it, and that brought it back to the front. Safari gives a clicked button no focus.
            onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); open(); }}
            className="tap-expand-y min-w-0 truncate rounded-xs font-medium text-primary hover:underline"
          >{name}</button>
        : <span data-testid="session-message-name" {...preview} className="min-w-0 truncate font-medium text-app-text">{name}</span>}
      {elsewhere && (
        <span data-testid="session-message-where" className="flex-shrink-0 italic text-app-text-muted">{tr(`sessionMessage.${now.state}`)}</span>
      )}
      {project && <span data-testid="session-message-project" title={project} className={`min-w-0 flex-shrink-[9] truncate text-app-text-muted ${elsewhere ? 'hidden @md:inline' : ''}`}>· {getProjectLabel(project)}</span>}
    </>
  );
}

function What({ entry }: { entry: SessionMessageEntry }) {
  const tr = useT();
  return (
    <span
      data-testid="session-message-what"
      className={`flex-shrink-0 rounded-xs border px-1 leading-4 ${entry.what === 'notice' ? 'border-amber-500/50 text-amber-700 dark:text-amber-400' : 'border-app-border text-app-text-secondary'}`}
    >{tr(`sessionMessage.what.${entry.what}`)}</span>
  );
}

const TONE: Record<SessionMessageStatus['tone'], string> = { live: 'text-app-text-secondary', ok: STATUS_INK.ok, wait: STATUS_INK.wait, danger: STATUS_INK.danger, muted: 'text-app-text-muted' };

function Status({ status }: { status: SessionMessageStatus }) {
  const tr = useT();
  const Icon = status.tone === 'live' || status.tone === 'muted' ? null : STATUS_ICON[status.tone === 'danger' ? 'danger' : status.tone];
  const words = tr(status.key, status.vars);
  return (
    <span data-testid="session-message-status" data-tone={status.tone} title={words} className={`flex min-w-0 flex-shrink-[3] items-center gap-1 ${TONE[status.tone]}`}>
      {status.tone === 'live' ? <SparkLoader size={12} activity="tool" className="flex-shrink-0" /> : Icon ? <Icon size={12} className="flex-shrink-0" aria-hidden /> : null}
      <span className="truncate">{words}</span>
    </span>
  );
}

function At({ at }: { at: SessionMessageEntry['at'] }) {
  const time = useTime(at);
  return time ? <span title={time.full} className="ml-auto flex-shrink-0 pl-1 tabular-nums text-app-text-muted">{time.short}</span> : null;
}

/** The first lines of the text, whole when hiding it would hide a single line. */
function Words({ entry, shown, anchor }: { entry: SessionMessageEntry; shown: 2 | 3; anchor: React.RefObject<HTMLElement | null> }) {
  const tr = useT();
  const [asked, setOpen] = useOpened(entry.key);
  const open = asked || !!entry.whole;
  const disclose = useDisclosureToggle();
  const rich = useContext(MessageMarkdownContext);
  const whole = useWholeText(entry);
  const text = open ? whole.text : entry.text;
  const { cleanText, mediaPaths, voicePaths } = useMemo(() => extractMediaPaths(text), [text]);
  const words = open ? cleanText : withoutFormulas(cleanText);
  const media = [...mediaPaths, ...(entry.media ?? []).filter((p) => !mediaPaths.includes(p))];
  const toggle = () => {
    disclose(anchor.current);
    if (!open) whole.load();
    setOpen(!open);
  };
  return (
    <>
      {entry.lead && <div className="text-mini text-app-text-muted">{tr(entry.lead)}</div>}
      {words && (
        <div className="session-text" data-testid="session-message-text" data-open={open || undefined} data-cut={(!open && !!entry.cut) || undefined} style={{ '--session-shown': shown, '--session-whole': shown + 1 } as React.CSSProperties}>
          <div ref={observeLines} className={open ? 'prose prose-sm max-w-none prose-p:my-0.5 prose-headings:my-1.5 prose-ul:my-0.5 prose-ol:my-0.5 prose-li:my-0 prose-pre:my-1.5 prose-blockquote:my-1' : 'prose prose-sm max-w-none'}>
            <ChatMarkdown components={open ? rich : NO_COMPONENTS}>{words}</ChatMarkdown>
          </div>
          {!entry.whole && <button type="button" data-testid="session-message-toggle" aria-expanded={open} onClick={toggle} className="session-more text-mini font-medium text-app-text-secondary hover:text-app-text">
            {tr(open ? 'sessionMessage.showLess' : 'sessionMessage.showAll')}
          </button>}
        </div>
      )}
      {media.map((path) => <div key={path} className="mt-1"><MediaRenderer path={path} isVoice={voicePaths.has(path)} isUserMessage={false} /></div>)}
    </>
  );
}
const NO_COMPONENTS = {};

/** The whole text of a call whose history copy is only its beginning, read once, on opening or copying. */
function useWholeText(entry: SessionMessageEntry): { text: string; load: () => Promise<string> } {
  const [full, setFull] = useState<string | null>(null);
  const load = async (): Promise<string> => {
    if (!entry.cut || full !== null) return full ?? entry.text;
    try {
      const { detail, args } = await chatApi.fetchToolDetail(entry.cut.messageId, entry.cut.toolCallId);
      const whole = wholeOf(entry, args, detail);
      if (whole) { setFull(whole); return whole; }
    } catch { /* the beginning stays, which is what is on screen */ }
    return entry.text;
  };
  return { text: full ?? entry.text, load };
}

function wholeOf(entry: SessionMessageEntry, args: unknown, detail: unknown): string | null {
  const a = (args ?? {}) as Record<string, unknown>, d = (detail ?? {}) as Record<string, unknown>;
  const said = typeof d.result === 'string' ? d.result : '';
  // A sub-agent's words are inside the envelope the spawn answered with.
  const pick = entry.what === 'result' ? [foregroundSpawnResult(said, entry.party.id ?? undefined)?.text]
    : entry.direction === 'from' ? [said] : [a.message, a.input, a.prompt, d.message];
  return pick.find((v): v is string => typeof v === 'string' && v.length > 0) ?? null;
}

/** Why it did not end well, and what a sub-agent ran as. */
function Notes({ entry }: { entry: SessionMessageEntry }) {
  const tr = useT();
  const reason = reasonText(tr, entry.reason);
  const { facts } = entry;
  const said = facts && [facts.agentType, facts.model && friendlyModelLabel(facts.model), facts.branch].filter(Boolean).join(' · ');
  return (
    <>
      {entry.error && <pre data-testid="session-message-error" className={`mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words text-mini ${STATUS_INK.danger}`}>{entry.error}</pre>}
      {reason && <div data-testid="session-message-reason" className="mt-0.5 break-words text-mini text-app-text-muted">{reason}</div>}
      {said && <div data-testid="session-message-facts" className="mt-0.5 truncate text-mini text-app-text-muted">{said}</div>}
    </>
  );
}

function useEntryMenu(entry: SessionMessageEntry, extra: readonly ObjectMenuEntry[] | undefined) {
  const tr = useT();
  const copy = useCopyWithToast();
  const now = usePeerNow(entry.party);
  const open = useOpenPeer(entry, entry.party, now);
  const whole = useWholeText(entry);
  const topicId = now.state === 'here' || now.state === 'archived' ? now.topicId ?? entry.party.topicId : undefined;
  const cardId = entry.party.kind === 'card' ? entry.party.id : null;
  const link = () => (topicId ? buildTabLinkForTarget({ kind: 'chat', key: topicId }) : cardId ? buildTaskLink(cardId) : null);
  return useObjectMenu({
    label: nameOf(entry.party, now, entry.direction, tr),
    testId: 'session-message-menu',
    items: [
      open && { id: 'open', label: tr(entry.peerMessageId || entry.direction === 'to' ? 'sessionMessage.openMessage' : 'sessionMessage.openChat'), icon: CornerDownRight, run: open },
      topicId && { id: 'window', label: tr('sessionMessage.openWindow'), icon: ExternalLink, run: () => popOutTopic(topicId) },
      !!entry.text && { id: 'copy-text', label: tr('objectMenu.copyText'), icon: Copy, run: async () => copy(await whole.load()), separated: !!open },
      (topicId || cardId) && { id: 'copy-link', label: tr('objectMenu.copyLink'), icon: LinkIcon, run: () => copy(link() ?? '') },
      entry.party.id && { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Hash, run: () => copy(entry.party.id!) },
      ...(extra ?? []),
    ],
  });
}

const HEADER = 'flex min-w-0 items-center gap-1.5 text-mini leading-5';
const BOX = '@container rounded border border-app-border bg-surface px-3 py-1.5';

interface SessionMessageProps {
  entry: SessionMessageEntry;
  /** The row's own verbs (pin, reply), after the ones every message has. */
  actions?: readonly ObjectMenuEntry[];
  /** Marks the chat puts on the row (a pin). */
  mark?: ReactNode;
}

export const SessionMessage = memo(function SessionMessage({ entry, actions, mark }: SessionMessageProps) {
  const header = useRef<HTMLDivElement>(null);
  const menu = useEntryMenu(entry, actions);
  return (
    <div {...menu.target} data-testid="session-message" data-entry={entry.key} data-direction={entry.direction} data-kind={entry.party.kind} data-what={entry.what} data-agent-id={entry.party.kind === 'subagent' ? entry.party.id ?? undefined : undefined} className={BOX}>
      <div ref={header} className={HEADER}>
        <Peer entry={entry} />
        <What entry={entry} />
        {entry.status && <Status status={entry.status} />}
        {mark}
        <At at={entry.at} />
      </div>
      <Words entry={entry} shown={3} anchor={header} />
      <Notes entry={entry} />
      {menu.menu}
    </div>
  );
});

function RunEntry({ entry, last, actions }: { entry: SessionMessageEntry; last: boolean; actions?: readonly ObjectMenuEntry[] }) {
  const tr = useT();
  const header = useRef<HTMLDivElement>(null);
  const menu = useEntryMenu(entry, actions);
  return (
    <div {...menu.target} data-testid="session-message" data-entry={entry.key} data-direction={entry.direction} data-kind={entry.party.kind} data-what={entry.what} data-agent-id={entry.party.kind === 'subagent' ? entry.party.id ?? undefined : undefined} className="border-t border-app-border-subtle py-1">
      <div ref={header} className={HEADER}>
        <span className="w-7 flex-shrink-0 whitespace-nowrap text-app-text-muted">{tr(`sessionMessage.${entry.direction}`)}</span>
        <What entry={entry} />
        {entry.status && <Status status={entry.status} />}
        <At at={entry.at} />
      </div>
      <Words entry={entry} shown={last ? 3 : 2} anchor={header} />
      <Notes entry={entry} />
      {menu.menu}
    </div>
  );
}

/**
 * Messages with the same session, one after the other with nothing between
 * them. The name is said once; the older ones past the fourth wait behind
 * «N more», and a jump to one of them opens the run.
 */
export const SessionMessageRun = memo(function SessionMessageRun({ entries, actions }: { entries: readonly SessionMessageEntry[]; actions?: readonly ObjectMenuEntry[] }) {
  const tr = useT();
  const topicId = useChatTopicId();
  const header = useRef<HTMLDivElement>(null);
  const disclose = useDisclosureToggle();
  const last = entries[entries.length - 1]!;
  const [all, setAll] = useOpened(`run:${entries[0]!.key}`);
  const hidden = !all && entries.length > RUN_SHOWN_WHOLE ? entries.length - RUN_TAIL : 0;
  const hiddenKeys = hidden ? entries.slice(0, hidden).map((e) => e.key.split(':')[0]).join(' ') : '';
  useEffect(() => {
    if (!hiddenKeys || !topicId) return;
    const reveal = () => {
      const target = peekScrollToMessage(topicId);
      if (target && hiddenKeys.split(' ').includes(target)) setAll(true);
    };
    reveal();
    window.addEventListener(SCROLL_TO_MESSAGE_EVENT, reveal);
    return () => window.removeEventListener(SCROLL_TO_MESSAGE_EVENT, reveal);
  }, [hiddenKeys, topicId, setAll]);
  const from = useTime(entries[0]!.at), to = useTime(last.at);
  const span = from && to && (from.short === to.short ? to.short : `${from.short} – ${to.short}`); // allow-emdash: a range of times
  return (
    <div data-testid="session-message-run" data-count={entries.length} className={BOX}>
      <div ref={header} className={`${HEADER} pb-1`}>
        <Peer entry={last} showWay={false} />
        <span className="flex-shrink-0 rounded-xs border border-app-border px-1 leading-4 text-app-text-secondary">{tr('sessionMessage.count', { n: entries.length })}</span>
        {span && <span className="ml-auto flex-shrink-0 pl-1 tabular-nums text-app-text-muted">{span}</span>}
      </div>
      {entries.length > RUN_SHOWN_WHOLE && (
        <button type="button" data-testid="session-message-more" aria-expanded={all} onClick={() => { disclose(header.current); setAll(!all); }} className="tap-expand-y mb-1 rounded-xs text-mini font-medium text-app-text-secondary hover:text-app-text">
          {all ? tr('sessionMessage.showLess') : tr('sessionMessage.more', { n: hidden })}
        </button>
      )}
      {entries.slice(hidden).map((e) => <RunEntry key={e.key} entry={e} last={e === last} actions={actions} />)}
    </div>
  );
});

/** The entries of one place in the flow: a run when they are all with one session, one row each otherwise. */
export function SessionMessages({ entries, actions, mark }: { entries: readonly SessionMessageEntry[]; actions?: readonly ObjectMenuEntry[]; mark?: ReactNode }) {
  if (entries.length > 1 && samePeer(entries)) return <SessionMessageRun entries={entries} actions={actions} />;
  return <div className="space-y-1">{entries.map((e) => <SessionMessage key={e.key} entry={e} actions={actions} mark={mark} />)}</div>;
}

const samePeer = (entries: readonly SessionMessageEntry[]): boolean => {
  const key = (e: SessionMessageEntry) => (e.party.kind === 'unknown' ? null : e.party.topicId ?? e.party.id);
  const first = key(entries[0]!);
  return first !== null && entries.every((e) => key(e) === first);
};
