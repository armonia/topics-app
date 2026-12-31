/**
 * The bell's rows that come from the hub (HUBBR-06, HUBBR-07): a «waiting for
 * you» item with «Open» and «Done», a failed automation with «Fix it», a
 * service with a problem, a subscription that runs out before its reset, a
 * machine that needs a look, a quota nearly full, an alert, an account event, a
 * contradiction of the agents' rules; and, in History, a line of the diary
 * and an event of the Claude proxy's log.
 *
 * One geometry for every row that asks something, of Topics or of the hub
 * (`RowShell`, the mockup's): 40px with a mouse, icon, title, and a second
 * line that ends with the time («· 4 min»), the buttons on the right; with a
 * finger the text wraps and the buttons go under it. The texts are the hub's own sentences; the names of
 * files and the hub's ids never reach the screen.
 */
import { useState, type ComponentType, type ReactNode } from 'react';
import {
  ArrowLeftRight, ArrowUpCircle, Bot, Check, ChevronRight, CircleDashed, CircleX, Clock, Clock3, Cpu, CreditCard, Eye, Gauge, History, KeyRound, Layers, Megaphone,
  ChevronsDown, ChevronsUp, Copy, ExternalLink, MessageCircle, MessageCircleQuestion, MonitorOff, PieChart, RotateCw, Scale, ServerCrash, Settings2, SkipForward, TriangleAlert, User, UserCog, Workflow, Wrench, type LucideIcon,
} from 'lucide-react';
import '../../lib/i18n-bell-words';
import { useLocale, useT } from '../../hooks/useT';
import { addCatalogue } from '../../lib/i18n';
import PROXY_EVENTS_IT from '../../lib/i18n-proxy-events-it';
import PROXY_EVENTS_EN from '../../lib/i18n-proxy-events-en';
import { accountNotes, proxyText, type ProxyEvent, type ProxyFamily, type ProxyTone } from '../../lib/proxyEvents';
import { useMobile } from '../../hooks/useMobile';
import { useBellActions } from '../../hooks/useBellPanel';
import { useProxyActivity } from '../../state/proxyActivity';
import { type BellEntry } from '../../lib/bellGroups';
import { bellTimeLabel, bellTimeUnderDay } from '../../lib/bellTime';
import { ageText } from '../../../../shared/duration';
import { useProjectFamilyLabel } from '../../lib/boardProjectsStore';
import { formatProjectFamilyLabel } from '../../../../shared/project-family';
import { automationKeyOfLink, hubPlaceOfLink, jarvisHref, type DiaryEntry, type WaitingKind } from '../../lib/hubSystem';
import { openHubPlace } from '../../lib/hubPlaces';
import { TOPIC_SUBJECT_PREFIX } from '../../../../shared/attention';
import { openAutomation } from '../../state/automationTarget';
import { healthSentence } from '../System/healthSentence';
import { healthTarget } from '../System/systemNav';
import { openHealthTarget } from '../System/openHealthTarget';
import { openTaskInApp } from '../../lib/openTaskLink';
import { boardApi } from '../../lib/board';
import { openChatSubject } from '../../lib/openSubject';
import { WARNING_TEXT, DANGER_TEXT, SUCCESS_TEXT } from '../../lib/popoverStyles';
import { STATUS_CHIP, STATUS_DOT } from '../../lib/statusVisual';
import { useSharedNow } from '../../state/useSharedNow';
import { Spinner } from '../Shared/Spinner';
import { useObjectMenu, useCopyWithToast, type ObjectMenuEntry, type ObjectMenuOptions } from '../Shared/ObjectMenu';
import { openExternalOnce } from '../../lib/openExternal';
import { answerOpenQuestion } from '../../lib/openQuestionAnswer';
import { OpenQuestionAnswer } from '../Chat/OpenQuestionAnswer';
import { AskClassChip } from '../Chat/AskClassChip';
import { PicturesButton } from '../Chat/AskImages';
import { RowActions } from './BellRowActions';

/** A row's own verbs for its right-click menu, beside the ones `RowShell` derives (open, unfold, copy). */
type RowVerbs = ObjectMenuOptions['items'];

/** The «open» action of a bell row: one button for automation, place and task rows. */
function OpenButton({ onOpen, target, label, className }: { onOpen: () => void; target: string; label: string; className: string }) {
  return (
    <button type="button" onClick={onOpen} className={className} data-testid="bell-open" data-target={target}>
      {label}
    </button>
  );
}


addCatalogue('it', PROXY_EVENTS_IT);
addCatalogue('en', PROXY_EVENTS_EN);

type HubEntry = Exclude<BellEntry, { source: 'topics' }>;

const WAITING_ICON: Record<WaitingKind, LucideIcon> = { decisione: Scale, spesa: CreditCard, pubblico: Megaphone, vista: Eye }; // allow-italian: the hub's wire values

const BUTTON = 'inline-flex items-center gap-1.25 font-medium whitespace-nowrap border transition-colors disabled:opacity-60';
// Outlined at rest, filled on the row under the pointer or the keyboard: five
// rows that ask are five names to read, not five blue blocks. A mouse press is
// not the keyboard's focus, so opening the bell fills nothing.
const PRIMARY = `${BUTTON} border-app-border-strong bg-app-surface text-(--primary-ink-chrome) group-hover/bellrow:bg-primary group-hover/bellrow:border-primary group-hover/bellrow:text-on-primary group-has-[:focus-visible]/bellrow:bg-primary group-has-[:focus-visible]/bellrow:border-primary group-has-[:focus-visible]/bellrow:text-on-primary hover:bg-primary-hover`;
const SECONDARY = `${BUTTON} border-app-border-strong bg-app-surface text-app-text hover:bg-app-hover`;

/**
 * The two looks of a row's button, sized for the pointer: 24 with a mouse, 36
 * with a finger (the mockup's). The 36 is the BOX; the area that answers a
 * finger is 44 tall (`.tap-expand`), which is what the usability audit holds a
 * touch target to, and the drawing stays the mockup's.
 */
// eslint-disable-next-line react-refresh/only-export-components -- the rows of this file and the bell share the button sizes
export function useBellButton(where: 'row' | 'bar' = 'bar'): { primary: string; secondary: string } {
  const { isMobile } = useMobile();
  // On a phone a row's button sits beside the text: drawn small, its touch area grown to 44 (counted from inside its border).
  const phone = where === 'row'
    ? "relative h-7 min-w-11 justify-center px-2.5 rounded-sm text-compact after:absolute after:-inset-2.25 after:content-['']"
    : 'h-11 min-w-11 justify-center px-3.5 rounded-md text-prose';
  const size = isMobile ? phone : 'h-6 px-2 rounded-sm text-compact';
  return { primary: `${PRIMARY} ${size}`, secondary: `${SECONDARY} ${size}` };
}

/**
 * «4 min», «21:26», «ieri»: the time of a row, kept fresh by the shared clock.
 * `underDay`: for a row of History, under its day's heading (`bellTimeUnderDay`).
 */
export function BellTime({ at, className = '', underDay = false }: { at: number; className?: string; underDay?: boolean }) {
  const tr = useT();
  const locale = useLocale();
  const now = useSharedNow();
  const label = (underDay ? bellTimeUnderDay : bellTimeLabel)(at, now, tr, locale);
  return <span className={`tabular-nums flex-shrink-0 ${className}`} title={new Date(at).toLocaleString(locale)} data-testid="bell-time">{label}</span>;
}

const providerName = (p: string) => p.charAt(0).toUpperCase() + p.slice(1);

/** «by today 18:00», «by tomorrow 09:00», «by 12 Nov»; «overdue» past it. */
function dueLabel(due: number, now: number, tr: ReturnType<typeof useT>): string {
  if (due < now) return tr('bell.overdue');
  const d = new Date(due);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const day = (t: number) => new Date(t).toDateString();
  if (day(due) === day(now)) return tr('bell.due.today', { time });
  if (day(due) === day(now + 86_400_000)) return tr('bell.due.tomorrow', { time });
  return tr('bell.due.date', { date: d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) });
}

/**
 * One row of «Now» that asks something, as the mockup draws it: icon, title,
 * and a second line that ends with the time («· 4 min»); the buttons beside
 * the text with a mouse, under it with a finger. With `onOpen` the text is a
 * button that opens the subject, otherwise it only takes the focus.
 */
/** What a row draws on its left: a lucide icon, or the loader for a line still running. */
type RowIcon = ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }>;

/** A line still running: the square loader in the footprint of the row icon (2px margin per side). */
function RunningGlyph({ size = 15, className = '' }: { size?: number; className?: string }) {
  return <Spinner size={size - 4} box={size} tone="current" activity="tool" className={className} />;
}

export function RowShell({ icon: Icon, tint, first, title, second, at, underDay, actions, aside, onOpen, attrs, full, iconLabel, verbs, below }: {
  icon: RowIcon;
  tint: string;
  first: boolean;
  title: ReactNode;
  second: ReactNode;
  at: number | null;
  /** A row of History, under its day's heading (`BellTime`). */
  underDay?: boolean;
  /** One button, or `RowActions` when there are more: the main one is always last, on the right. */
  actions?: ReactNode;
  /** A reading that stays beside the text everywhere (the quota bar). */
  aside?: ReactNode;
  onOpen?: () => void;
  /** The `data-*` the specs read, on the row. */
  attrs: Record<string, string | undefined>;
  /**
   * The whole text of a row that can be longer than its line (the «why» of
   * an item, an error, an alert that ends with what to do): the hover shows
   * it, and a click on a row that opens nothing unfolds it on several lines.
   */
  full?: string;
  /** The word the icon stands for (failed, running), for the hover and screen readers. */
  iconLabel?: string;
  /** The verbs of the row's buttons, repeated in its right-click menu. */
  verbs?: RowVerbs;
  /** The actions are an answer to give (options, a free text): they take their own line, and the question is read whole. */
  below?: boolean;
}) {
  const tr = useT();
  const { isMobile } = useMobile();
  const copy = useCopyWithToast();
  const [unfolded, setUnfolded] = useState(false);
  const canUnfold = !!full && !onOpen;
  const copyText = full ?? (typeof title === 'string' ? title : '');
  const rowMenu = useObjectMenu({
    label: copyText || tr('objectMenu.open'),
    testId: 'bell-row-menu',
    items: [
      onOpen && { id: 'open', label: tr('objectMenu.open'), icon: ExternalLink, run: onOpen },
      canUnfold && (unfolded
        ? { id: 'collapse', label: tr('objectMenu.collapse'), icon: ChevronsUp, run: () => setUnfolded(false) }
        : { id: 'expand', label: tr('objectMenu.expand'), icon: ChevronsDown, run: () => setUnfolded(true) }),
      ...(verbs ?? []),
      copyText && { id: 'copy-text', label: tr('objectMenu.copyText'), icon: Copy, run: () => copy(copyText), separated: true },
    ],
  });
  const wrapped = isMobile || unfolded;
  const body = (
    <>
      {iconLabel
        ? <span className={`flex-shrink-0 self-start ${isMobile ? 'mt-0.5' : 'mt-0.75'} ${tint}`} title={iconLabel} data-testid="bell-row-status"><Icon size={isMobile ? 16 : 15} aria-hidden="true" /><span className="sr-only">{iconLabel}</span></span>
        : <Icon size={isMobile ? 16 : 15} className={`flex-shrink-0 self-start ${isMobile ? 'mt-0.5' : 'mt-0.75'} ${tint}`} aria-hidden="true" />}
      <span className="min-w-0 flex-1" title={full}>
        <span className={`block font-medium text-app-text ${isMobile ? `text-body-lg leading-[19px] ${unfolded ? 'break-words' : 'line-clamp-2'}` : `text-compact leading-4 ${unfolded ? 'break-words' : below ? 'line-clamp-2' : 'truncate'}`}`}>{title}</span>
        <span className={`flex items-center gap-1.25 text-app-text-secondary min-w-0 ${isMobile ? 'text-prose leading-[18px] flex-wrap gap-y-0.5' : unfolded ? 'text-compact leading-4 flex-wrap gap-y-0.5' : 'text-compact leading-4 whitespace-nowrap overflow-hidden'} ${wrapped ? '[&_.truncate]:whitespace-normal [&_.truncate]:overflow-visible [&_.truncate]:[overflow-wrap:anywhere]' : ''}`}>
          {second}
          {at !== null && <span className="flex-shrink-0 text-app-text-muted">·</span>}
          {at !== null && <BellTime at={at} underDay={underDay} className="text-app-text-muted" />}
        </span>
      </span>
    </>
  );
  // With a finger the text is a target of its own: 44 at least.
  const text = `flex-1 min-w-0 flex items-center gap-2.5 text-left outline-none${isMobile ? ' min-h-11' : ''}`;
  return (
    <li
      className={`group/bellrow flex gap-x-2.5 hover:bg-app-hover focus-within:bg-app-hover transition-colors ${isMobile ? `pl-3.5 pr-3 py-2 ${below ? 'flex-wrap items-start' : 'items-center'}` : `${below ? 'flex-wrap items-start py-2' : 'items-center py-1'} pl-3 pr-2.5 min-h-10`}`}
      data-unfolded={unfolded ? 'true' : undefined}
      {...attrs}
      {...rowMenu.target}
    >
      {rowMenu.menu}
      {onOpen
        ? <button type="button" data-inbox-row="" data-subject={attrs['data-subject']} tabIndex={first ? 0 : -1} onClick={onOpen} className={text}>{body}</button>
        : canUnfold
          ? (
            <button type="button" data-inbox-row="" tabIndex={first ? 0 : -1} aria-expanded={unfolded} onClick={() => setUnfolded((u) => !u)} className={text} data-testid="bell-row-text">
              {body}
            </button>
          )
          : <div data-inbox-row="" tabIndex={first ? 0 : -1} className={text}>{body}</div>}
      {aside && <div className="flex-shrink-0 self-center">{aside}</div>}
      {actions && <div className={`flex items-center flex-shrink-0 ${below ? 'basis-full pl-6.5 gap-1.5 mt-1' : isMobile ? '[&>*:not(:last-child)]:hidden' : 'gap-1'}`}>{actions}</div>}
    </li>
  );
}

const CARD_CLASSES = new Set(['money', 'people', 'public', 'irreversible', 'visual', 'decision']);

const joinedByComma = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(', ');

/** «3 h fa»: the age of a row, in the words of `ageText`. */
function ago(ms: number, locale: 'it' | 'en'): string {
  const age = ageText(ms, locale);
  return ms < 60_000 ? age : `${age} ${locale === 'it' ? 'fa' : 'ago'}`;
}

const joined = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');

/** A row's way to the view where its subject lives (Processi, Account e quote). */
function OpenUtility({ type, label, testId, className, onNavigate }: { type: 'processes' | 'accounts'; label: string; testId: string; className: string; onNavigate?: () => void }) {
  return (
    <button
      type="button"
      onClick={() => {
        onNavigate?.();
        window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type } }));
      }}
      className={className}
      data-testid={testId}
    >
      {label}
    </button>
  );
}

export function HubRow({ entry, first, onNavigate, onShowAccounts, jarvis }: {
  entry: HubEntry;
  first: boolean;
  onNavigate?: () => void;
  /** An account row's way to the whole log of the accounts (History, «Account Claude»). */
  onShowAccounts?: () => void;
  /** Where «Write to Jarvis» goes (the hub's `hub-config`); null: no such button. */
  jarvis?: { whatsapp: string | null; discord: string | null } | null;
}) {
  const tr = useT();
  const now = useSharedNow();
  const button = useBellButton('row');
  const locale = useLocale();
  const project = useProjectFamilyLabel(entry.source === 'card' ? entry.card.projectId ?? '' : '', entry.source === 'card');
  const { closeWaiting, fix, renew } = useBellActions();
  // An account row says how it happened from the proxy's profiles (one shared read).
  const proxyLog = useProxyActivity(entry.source === 'account');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const attrs = { 'data-testid': 'bell-row', 'data-source': entry.source };
  const run = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setFailure(null);
    const reason = await action();
    setBusy(false);
    if (reason === null) setDone(true);
    else setFailure(reason);
  };
  const error = failure && <span className={`truncate ${DANGER_TEXT}`} data-testid="bell-row-error">{failure}</span>;
  // The menu's copies of the row's buttons: same handlers, same labels.
  const openVerb = (go: () => void): ObjectMenuEntry => ({ id: 'open', label: tr('bell.open'), icon: ExternalLink, run: () => { onNavigate?.(); go(); } });
  const openAccounts = () => { onNavigate?.(); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'accounts' } })); };
  const utilityVerb = (type: 'processes' | 'accounts'): ObjectMenuEntry => ({
    id: `open-${type}`,
    label: tr(type === 'processes' ? 'bell.openProcesses' : 'bell.openAccounts'),
    icon: ExternalLink,
    run: () => { onNavigate?.(); window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type } })); },
  });

  switch (entry.source) {
    case 'waiting': {
      const item = entry.item;
      if (done) return null;
      const jarvisLink = jarvisHref(jarvis ?? null, tr('bell.jarvis.text', { title: item.title }));
      return (
        <RowShell
          attrs={attrs}
          icon={WAITING_ICON[item.kind]}
          tint={WARNING_TEXT}
          first={first}
          title={item.title}
          // How long it has waited, also next to a deadline: the hub showed both.
          at={item.since}
          full={joined([item.title, item.why, item.from && tr('bell.from', { who: item.from })])}
          verbs={[
            !!jarvisLink && { id: 'jarvis', label: tr('bell.jarvis'), icon: MessageCircle, run: () => openExternalOnce(jarvisLink) },
            item.automationKey ? openVerb(() => openAutomation(item.automationKey!))
              : item.place ? openVerb(() => openHubPlace(item.place!))
                : item.link && { id: 'open', label: tr('bell.open'), icon: ExternalLink, run: () => openExternalOnce(item.link!) },
            { id: 'done', label: tr('bell.done'), icon: Check, disabled: busy, run: () => run(() => closeWaiting(item.id)) },
          ]}
          second={error || (
            <>
              {item.due !== null && (
                <span className={`flex items-center gap-1 flex-shrink-0 font-medium ${WARNING_TEXT}`} data-testid="bell-due">
                  <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT.wait}`} aria-hidden="true" />
                  {dueLabel(item.due, now, tr)}
                </span>
              )}
              <span className={`flex-shrink-0 px-1.25 rounded-xs font-semibold text-mini leading-4 ${STATUS_CHIP.wait}`}>{tr(`bell.kind.${item.kind}`)}</span>
              {/* Who asks gives up its room before the reason does: a price cut to its first digit says nothing. */}
              {item.from && <span className="min-w-0 shrink-[99] truncate text-app-text-muted" data-testid="bell-from">{tr('bell.from', { who: item.from })}</span>}
              {item.why && <span className="truncate" data-testid="bell-why">{item.why}</span>}
            </>
          )}
          actions={(
            <RowActions
              main={item.automationKey ? (
                <OpenButton onOpen={() => { onNavigate?.(); openAutomation(item.automationKey!); }} target="automation" label={tr('bell.open')} className={button.primary} />
              ) : item.place ? (
                <OpenButton onOpen={() => { onNavigate?.(); openHubPlace(item.place!); }} target={item.place.kind} label={tr('bell.open')} className={button.primary} />
              ) : item.link && (
                <a href={item.link} target="_blank" rel="noopener noreferrer" className={button.primary} data-testid="bell-open">{tr('bell.open')}</a>
              )}
            >
              {jarvisLink && (
                <a href={jarvisLink} target="_blank" rel="noopener noreferrer" className={button.secondary} data-testid="bell-jarvis" title={tr('bell.jarvis')} aria-label={tr('bell.jarvis')}>
                  <MessageCircle size={12} aria-hidden="true" />
                </a>
              )}
              <button type="button" disabled={busy} onClick={() => void run(() => closeWaiting(item.id))} className={button.secondary} data-testid="bell-done">
                <Check size={12} aria-hidden="true" />
                {tr('bell.done')}
              </button>
            </RowActions>
          )}
        />
      );
    }
    case 'open-question': {
      // A question an agent pinned in a chat: answered here as in the chat (options and «Other»).
      const { question, chatName, sessionKey, card } = entry;
      const open = () => (card ? openTaskInApp({ taskId: card.id }) : openChatSubject(`${TOPIC_SUBJECT_PREFIX}${question.topicId}`, chatName));
      return (
        <RowShell
          attrs={{ ...attrs, 'data-open-question': question.id }}
          icon={MessageCircleQuestion}
          tint={WARNING_TEXT}
          first={first}
          title={question.question}
          at={Date.parse(question.createdAt)}
          full={question.question}
          verbs={[openVerb(open)]}
          second={(
            <>
              <AskClassChip askClass={question.class} />
              <button
                type="button"
                onClick={() => { onNavigate?.(); open(); }}
                className="tap-expand min-w-0 truncate hover:text-app-text hover:underline"
                data-testid="bell-open-question-chat"
              >
                {tr('openQuestion.inChat', { chat: chatName })}
              </button>
            </>
          )}
          below
          aside={<PicturesButton question={question} />}
          actions={(
            <OpenQuestionAnswer
              question={question}
              pictures={false}
              className="flex"
              onAnswer={async (answer) => {
                const sent = card ? await boardApi.answer(card.projectId, card.id, [{ id: question.id, answer }]).then(() => true) : await answerOpenQuestion(question, sessionKey, answer);
                if (!sent) throw new Error('not sent');
              }}
            />
          )}
        />
      );
    }
    case 'card': {
      // A card in review: the question it carries, or its title when it asks nothing.
      const c = entry.card;
      const open = () => { onNavigate?.(); openTaskInApp({ taskId: c.id }); };
      return (
        <RowShell
          attrs={{ ...attrs, 'data-ask-class': c.humanAskClass ?? undefined }}
          icon={WAITING_ICON.decisione}
          tint={WARNING_TEXT}
          first={first}
          title={c.humanAsk ?? c.text}
          at={null}
          full={joined([c.humanAsk, c.text])}
          verbs={[openVerb(() => openTaskInApp({ taskId: c.id }))]}
          second={(
            <>
              {c.humanAskClass && CARD_CLASSES.has(c.humanAskClass) && (
                <span className={`flex-shrink-0 px-1.25 rounded-xs font-semibold text-mini leading-4 ${STATUS_CHIP.wait}`} data-testid="bell-reason">{tr(`bell.class.${c.humanAskClass}`)}</span>
              )}
              <span className="truncate text-app-text-muted" data-testid="bell-card-where">
                {joinedByComma([c.projectId && formatProjectFamilyLabel(project), c.reviewAt && ago(now - Date.parse(c.reviewAt), locale)])}
              </span>
            </>
          )}
          actions={<OpenButton onOpen={open} target="task" label={tr(c.humanAsk ? 'bell.answer' : 'bell.open')} className={button.primary} />}
        />
      );
    }
    case 'needs-you': {
      // One row of the list `/api/needs-you`: a card, a registry entry or a chat, once.
      const r = entry.row;
      const web = !!r.link && /^https?:\/\//.test(r.link) ? r.link : null;
      // A chat has no card and no address of its own: without this its row was the one that opened nothing.
      const automationKey = automationKeyOfLink(r.link);
      const place = hubPlaceOfLink(r.link);
      const inApp = r.taskId ? () => openTaskInApp({ taskId: r.taskId! })
        : r.source === 'chat' ? () => openChatSubject(r.key, r.title)
          : automationKey ? () => openAutomation(automationKey)
            : place && (() => openHubPlace(place));
      return (
        <RowShell
          attrs={{ ...attrs, 'data-needs-you-source': r.source }}
          icon={WAITING_ICON.decisione}
          tint={WARNING_TEXT}
          first={first}
          title={r.title}
          at={r.since}
          full={r.title}
          verbs={[
            inApp ? openVerb(inApp) : !!web && { id: 'open', label: tr('bell.open'), icon: ExternalLink, run: () => openExternalOnce(web) },
          ]}
          second={(
            <>
              {r.due !== null && (
                <span className={`flex items-center gap-1 flex-shrink-0 font-medium ${WARNING_TEXT}`} data-testid="bell-due">
                  <span className={`w-1.5 h-1.5 rounded-full ${STATUS_DOT.wait}`} aria-hidden="true" />
                  {dueLabel(r.due, now, tr)}
                </span>
              )}
              <span className={`flex-shrink-0 px-1.25 rounded-xs font-semibold text-mini leading-4 ${STATUS_CHIP.wait}`} data-testid="bell-reason">{tr(`bell.reason.${r.reason}`)}</span>
            </>
          )}
          actions={inApp ? (
            <OpenButton onOpen={() => { onNavigate?.(); inApp(); }} target={r.taskId ? 'task' : r.source === 'chat' ? 'chat' : automationKey ? 'automation' : place!.kind} label={tr('bell.open')} className={button.primary} />
          ) : web ? (
            <a href={web} target="_blank" rel="noopener noreferrer" className={button.primary} data-testid="bell-open">{tr('bell.open')}</a>
          ) : undefined}
        />
      );
    }
    case 'automation': {
      // The same automation the Automations row counts among «da sistemare»:
      // the hub's reason on the second line, «Open» lands on its card there.
      const a = entry.automation;
      return (
        <RowShell
          attrs={{ ...attrs, 'data-gate': a.gate ? 'true' : undefined }}
          icon={Workflow}
          tint={WARNING_TEXT}
          first={first}
          title={a.title}
          at={a.since}
          full={joined([a.title, a.reason])}
          verbs={[openVerb(() => openAutomation(a.key))]}
          second={(
            <>
              <span className={`flex-shrink-0 px-1.25 rounded-xs font-semibold text-mini leading-4 ${STATUS_CHIP.wait}`}>{tr(a.gate ? 'bell.kind.gate' : 'bell.kind.automation')}</span>
              {a.reason && <span className="truncate" data-testid="bell-why">{a.reason}</span>}
            </>
          )}
          actions={(
            <button
              type="button"
              onClick={() => { onNavigate?.(); openAutomation(a.key); }}
              className={button.primary}
              data-testid="bell-open"
              data-target="automation"
            >
              {tr('bell.open')}
            </button>
          )}
        />
      );
    }
    case 'failed': {
      const job = entry.job;
      return (
        <RowShell
          attrs={attrs}
          icon={Workflow}
          tint={DANGER_TEXT}
          first={first}
          title={job.title}
          at={job.at}
          full={joined([job.title, job.reason ?? tr('bell.failed')])}
          verbs={[openVerb(() => openAutomation(job.key)), !done && { id: 'fix', label: tr('bell.fix'), icon: Wrench, disabled: busy, run: () => run(() => fix(job.key)) }]}
          second={error || <span className="truncate">{job.reason ?? tr('bell.failed')}</span>}
          actions={done
            ? <span className="text-compact text-app-text-secondary" data-testid="bell-fix-queued">{tr('bell.fixQueued')}</span>
            : (
              <button type="button" disabled={busy} onClick={() => void run(() => fix(job.key))} className={button.primary} data-testid="bell-fix">
                <Wrench size={12} aria-hidden="true" />
                {tr('bell.fix')}
              </button>
            )}
          onOpen={() => { onNavigate?.(); openAutomation(job.key); }}
        />
      );
    }
    case 'service':
      // The service is read where the machine is: Processi lists it with its state and port.
      return (
        <RowShell attrs={attrs} icon={ServerCrash} tint={DANGER_TEXT} first={first} title={entry.service.name} at={null}
          full={joined([entry.service.name, entry.service.problem ?? tr('bell.service.stopped')])} verbs={[utilityVerb('processes')]}
          second={<span className="truncate">{entry.service.problem ?? tr('bell.service.stopped')}</span>}
          actions={<OpenUtility type="processes" label={tr('bell.openProcesses')} testId="bell-open-processes" className={button.secondary} onNavigate={onNavigate} />} />
      );
    case 'machine': {
      const m = entry.machine;
      const title = m.machine === 'mac' ? tr('bell.machine.mac', { state: m.state }) : tr(`bell.machine.pc.${m.state}`);
      const hint = m.why ?? tr(m.machine === 'mac' ? 'bell.machine.macHint' : `bell.machine.pc.${m.state}Hint`);
      return (
        <RowShell attrs={{ ...attrs, 'data-machine': m.machine, 'data-tone': m.tone }} icon={m.machine === 'mac' ? Cpu : MonitorOff} tint={m.tone === 'bad' ? DANGER_TEXT : WARNING_TEXT}
          first={first} title={title} at={null} full={joined([title, hint])} verbs={[utilityVerb('processes')]}
          second={<span className="truncate" data-testid="bell-machine-hint">{hint}</span>}
          actions={<OpenUtility type="processes" label={tr('bell.openProcesses')} testId="bell-open-processes" className={button.secondary} onNavigate={onNavigate} />} />
      );
    }
    case 'outlook': {
      const o = entry.outlook;
      const title = tr('bell.outlook.title', { provider: providerName(o.provider), text: o.text });
      const hint = o.sub ?? tr('bell.outlook.hint');
      return (
        <RowShell attrs={{ ...attrs, 'data-provider': o.provider, 'data-tone': o.tone }} icon={Clock} tint={o.tone === 'bad' ? DANGER_TEXT : WARNING_TEXT}
          first={first} title={title} at={null} full={joined([title, hint])} verbs={[utilityVerb('accounts')]}
          second={<span className="truncate" data-testid="bell-outlook-sub">{hint}</span>}
          actions={<OpenUtility type="accounts" label={tr('bell.openAccounts')} testId="bell-open-accounts" className={button.secondary} onNavigate={onNavigate} />} />
      );
    }
    case 'quota': {
      const q = entry.quota;
      const fiveHourFull = (q.fiveHour ?? 0) > q.used;
      const pct = fiveHourFull ? q.fiveHour ?? q.used : q.used;
      return (
        <RowShell
          attrs={attrs}
          icon={Gauge}
          tint="text-app-text-tertiary"
          first={first}
          title={tr(`bell.quota.${fiveHourFull ? 'fiveHour' : 'week'}${pct >= 100 ? 'Spent' : ''}`, { provider: providerName(q.provider) })}
          at={null}
          onOpen={openAccounts}
          second={<span className="truncate">{tr(fiveHourFull ? 'bell.quota.fiveHourHint' : 'bell.quota.weekHint')}</span>}
          aside={(
            <span className="flex flex-col items-end gap-0.75 w-16" data-testid="bell-quota" data-pct={pct}>
              <span className={`text-compact font-semibold tabular-nums ${WARNING_TEXT}`}>{pct}%</span>
              <span className="w-full h-1 rounded-full bg-app-border overflow-hidden" aria-hidden="true">
                <span className={`block h-full ${STATUS_DOT.wait}`} style={{ width: `${Math.min(100, pct)}%` }} />
              </span>
            </span>
          )}
        />
      );
    }
    case 'alert':
      return (
        <RowShell attrs={attrs} icon={entry.alert.source === 'soglia-progetto' ? PieChart : Gauge} tint="text-app-text-tertiary" first={first} // allow-italian: the hub's wire value
          title={entry.alert.subject || entry.alert.message} at={null} full={entry.alert.message} onOpen={openAccounts}
          second={<span className="truncate" data-testid="bell-alert-message">{entry.alert.message}</span>} />
      );
    case 'account': {
      const e = entry.event;
      const icon = e.kind === 'switched' ? ArrowLeftRight : e.kind === 'token' ? KeyRound : Gauge;
      const title = e.kind === 'switched'
        ? (e.account ? tr('bell.account.switched', { from: e.account, to: e.to ?? '?' }) : tr('bell.account.switchedTo', { to: e.to ?? '?' }))
        : e.type === 'cap-exhausted'
          ? tr('bell.account.cap')
          : tr(e.kind === 'token' ? 'bell.account.token' : 'bell.account.limit', { account: e.account ?? tr('bell.account.all') });
      // How it happened (automatic for a 429, the minutes, the proxy's error), then how often.
      const note = (proxyLog ? accountNotes(e.latest, proxyLog.profiles) : []).map((n) => proxyText(n, tr)).join(', ');
      const times = e.count > 1 ? tr('bell.account.times', { n: e.count }) : tr('bell.account.once');
      // An expired token is renewed from the row, as the proxy's dashboard does.
      const profile = e.kind === 'token' ? e.profile : null;
      return (
        <RowShell attrs={{ ...attrs, 'data-type': e.type }} icon={icon} tint={e.kind === 'switched' ? 'text-app-text-tertiary' : e.kind === 'token' || e.account === null ? DANGER_TEXT : WARNING_TEXT}
          first={first} title={title} at={e.at} full={joined([title, note, times])}
          verbs={[
            profile && !done && { id: 'renew', label: tr('bell.renew'), icon: RotateCw, disabled: busy, run: () => run(() => renew(profile)) },
            onShowAccounts && { id: 'account-history', label: tr('bell.account.history'), icon: History, run: onShowAccounts },
          ]}
          second={error || (
            <>
              {note && <span className="truncate font-medium text-app-text-secondary" data-testid="bell-account-note">{note}</span>}
              {note && <span className="flex-shrink-0 text-app-text-muted">·</span>}
              <span className={note ? 'flex-shrink-0' : 'truncate'}>{times}</span>
            </>
          )}
          actions={(
            <RowActions
              main={profile && (done
                ? <span className="text-compact text-app-text-secondary" data-testid="bell-renewed">{tr('bell.renewed')}</span>
                : (
                  <button type="button" disabled={busy} onClick={() => void run(() => renew(profile))} className={button.secondary} data-testid="bell-renew">
                    {tr('bell.renew')}
                  </button>
                ))}
            >
              {onShowAccounts && (
                <button type="button" onClick={onShowAccounts} className={button.secondary} aria-label={tr('bell.account.history')} title={tr('bell.account.history')} data-testid="bell-account-history">
                  <History size={12} aria-hidden="true" />
                </button>
              )}
            </RowActions>
          )} />
      );
    }
    case 'contradiction':
      return (
        <RowShell attrs={attrs} icon={Layers} tint="text-app-text-tertiary" first={first} title={tr('bell.contradiction')} at={null} full={entry.item.why}
          second={<span className="truncate">{entry.item.why}</span>} />
      );
    case 'health': {
      const said = healthSentence(tr, entry.problem);
      const place = healthTarget(entry.problem.destination);
      const go = () => { onNavigate?.(); openHealthTarget(place); };
      return (
        <RowShell attrs={{ ...attrs, 'data-severity': entry.problem.severity }} icon={TriangleAlert}
          tint={entry.problem.severity === 'error' ? DANGER_TEXT : WARNING_TEXT} first={first}
          title={said} at={null} full={said} onOpen={go}
          second={<span className="truncate">{tr(`bell.health.${place.kind === 'system' ? place.section : place.kind}`)}</span>}
          actions={<OpenButton onOpen={go} target={place.kind} label={tr('bell.open')} className={button.secondary} />} />
      );
    }
  }
}

const DIARY_ICON: Record<DiaryEntry['kind'], LucideIcon> = { auto: Workflow, app: Workflow, workflow: Workflow, agente: Bot, tu: User }; // allow-italian: the hub's wire values

const DIARY_OUTCOMES = new Set(['ok', 'error', 'undelivered', 'skipped', 'running', 'queued']);

/** The state of a line, as an icon the eye reads and a word for the hover and screen readers. */
const DIARY_STATUS: Record<string, { icon: RowIcon; tint: string }> = {
  error: { icon: CircleX, tint: DANGER_TEXT },
  undelivered: { icon: CircleX, tint: DANGER_TEXT },
  running: { icon: RunningGlyph, tint: 'text-primary' },
  queued: { icon: Clock3, tint: 'text-app-text-tertiary' },
  skipped: { icon: SkipForward, tint: 'text-app-text-muted' },
};

/**
 * A line of the hub's diary in History: the same row as the rest of the
 * panel, its state said by the icon and in words, its whole text a click
 * away; a line about an automation or a workflow opens it in Automazioni, a
 * job born from a card of the board opens the task.
 */
export function DiaryRow({ entry, onNavigate }: { entry: DiaryEntry; onNavigate?: () => void }) {
  const tr = useT();
  const button = useBellButton();
  const status = entry.outcome ? DIARY_STATUS[entry.outcome] : undefined;
  const Icon = status?.icon ?? DIARY_ICON[entry.kind] ?? CircleDashed;
  const known = entry.outcome !== null && DIARY_OUTCOMES.has(entry.outcome);
  const word = known ? tr(`bell.diary.outcome.${entry.outcome}`) : null;
  const second = joined([entry.what, entry.who]);
  const key = entry.automationKey;
  const taskId = entry.taskId;
  const open = key
    ? { label: tr('bell.diary.open', { title: entry.title }), target: 'automation', go: () => openAutomation(key) }
    : taskId
      ? { label: tr('bell.diary.openTask', { title: entry.title }), target: 'task', go: () => openTaskInApp({ taskId }) }
      : null;
  return (
    <RowShell
      attrs={{ 'data-testid': 'bell-diary-row', 'data-kind': entry.kind, 'data-outcome': entry.outcome ?? undefined }}
      icon={Icon}
      tint={status?.tint ?? 'text-app-text-tertiary'}
      iconLabel={word ?? undefined}
      first={false}
      title={entry.title}
      at={entry.at}
      underDay
      full={joined([entry.title, entry.what, entry.who, word])}
      second={<span className="truncate">{second}</span>}
      verbs={[open && { id: 'open', label: open.label, icon: ExternalLink, run: () => { onNavigate?.(); open.go(); } }]}
      actions={open && (
        <button
          type="button"
          onClick={() => { onNavigate?.(); open.go(); }}
          className={button.secondary}
          aria-label={open.label}
          title={open.label}
          data-testid="bell-diary-open"
          data-target={open.target}
        >
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      )}
    />
  );
}

const PROXY_ICON: Record<ProxyFamily, LucideIcon> = {
  switch: ArrowLeftRight, limit: Gauge, token: KeyRound, retry: RotateCw, account: UserCog, settings: Settings2, upgrade: ArrowUpCircle, other: CircleDashed,
};

/** The hub's five dots, as the rest of the panel colours a state. */
const PROXY_TINT: Record<ProxyTone, string> = {
  ok: SUCCESS_TEXT, info: 'text-primary', warn: WARNING_TEXT, bad: DANGER_TEXT, muted: 'text-app-text-muted',
};

/**
 * An event of the Claude proxy's log in History, as the hub's Activity
 * table showed it: the sentence, the severity as the icon's colour (and in
 * words for the hover and screen readers), the detail the hub wrote small
 * beside it, and the hour and minute under the day's heading.
 */
export function ProxyRow({ event }: { event: ProxyEvent }) {
  const tr = useT();
  const title = proxyText(event.text, tr);
  const detail = event.detail ? proxyText(event.detail, tr) : null;
  const who = tr('proxy.who');
  const tone = tr(`proxy.tone.${event.tone}`);
  return (
    <RowShell
      attrs={{ 'data-testid': 'bell-proxy-row', 'data-type': event.type, 'data-tone': event.tone }}
      icon={PROXY_ICON[event.family]}
      tint={PROXY_TINT[event.tone]}
      iconLabel={tone}
      first={false}
      title={title}
      at={event.at}
      underDay
      full={joined([title, detail, who, tone])}
      second={(
        <>
          {detail && <span className="truncate font-medium" data-testid="bell-proxy-detail">{detail}</span>}
          {detail && <span className="flex-shrink-0 text-app-text-muted">·</span>}
          <span className={detail ? 'flex-shrink-0' : 'truncate'}>{who}</span>
        </>
      )}
    />
  );
}
