import { useProjectNames } from '../lib/projectLabel';
import { channelName, channelsWithNews } from '../lib/channelColumn';
import { useProjectChannels } from '../state/channelColumn';
import { createContext, useContext, useCallback, useMemo, useEffect, useState, type ReactNode } from 'react';
import { attentionOf, useAttentionRows, useAttentionStore } from '../state/attention';
import { boardLitCards, describeProjectAttention, projectAttention, projectAttentionChildren } from '../state/attentionRollups';
import { chromeAttentionSubjects, notificationsToWithdraw, trayChatItems, type ChromeSubject } from '../state/attentionTotal';
import { useTopics, useTerminalSessions } from '../contexts/TopicsContext';
import { getTerminalSessionFromPaneId } from '../state/pane/adapters';
import { isTauri } from '../lib/shell';
import { LateNotice } from '../components/System/LateNotice';
import { retryingChunk } from '../lib/chunkReloadGuard';
import { lazyWarm } from '../lib/lazyWarm';
import { tauriInvoke } from '../lib/shell/tauri';
import { useBoardTasks } from '../lib/boardTasksStore';
import { usePersonRuleReady } from '../lib/personRule';
import type { BoardTask } from '../lib/board';
import { trayBoardGroups, trayAgentStates } from '../../../shared/tray-board';
import { isMainWindow } from '../lib/windowRole';
import { useT } from './useT';
import { cardWork } from '../lib/meterReading';
import { meterSentence } from '../lib/meterText';
import { useMachinesOverview } from './useMachinesOverview';
import { trayMachines } from '../lib/trayMachines';
import { terminalSubject, topicSubject } from '../../../shared/attention';
import { useDominantAction } from '../state/agentActionHooks';
import { inboxModel, type InboxModel } from '../lib/inboxModel';
import { NO_HUB, bellLayout, bellTone, questionsOfCards, questionsOfLiveChats, type BellLayout, type BellTone } from '../lib/bellGroups';
import { useNeedsYou } from '../state/needsYou';
import { dockNumber } from '../lib/dockCount';
import { useAllOpenQuestions } from '../state/openQuestionsAll';
import { useAsksByName } from '../state/asksByName';
import { useQuestionsToAnswer } from './useQuestionsToAnswer';
import { ChatQuestionsContext, questionsByChat, type QuestionsByChat } from '../state/chatQuestions';
import { useSystemHealth } from '../state/systemHealth';
import { useBellHubPart, type BellHubPart } from '../state/bellHubPart';

const NO_CARDS: readonly BoardTask[] = [];

/** The hub's part of the ledger runs in its own chunk: its parsers are not needed to paint the first frame. */
const BellHubSource = lazyWarm(retryingChunk('BellHubSource', () => import('./BellHubSource')), (m) => m.default);

/**
 * The time by the minute, for the menu of the tray: it is read with the window
 * hidden, when the shared clock of the visible rows is stopped. Still with no
 * card at work.
 */
function useMinuteClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const read = () => setNow(Date.now());
    const first = setTimeout(read, 0); // `now` is as old as the last card at work
    const timer = setInterval(read, 60_000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [running]);
  return now;
}

/**
 * THE BELL'S LEDGER: the rows of «Ora» and their total, computed once for the
 * window. The Dock, the tray, the PWA badge, the bell's button and its «Ora»
 * tab all read this, so they cannot say different numbers.
 */
export interface BellLedger {
  model: InboxModel;
  layout: BellLayout;
  total: number;
  tone: BellTone;
  hub: Omit<BellHubPart, 'hub' | 'look'>;
}

const NO_LEDGER: BellLedger = {
  model: { waiting: [], finished: [], working: [] }, layout: { top: [], failed: [], groups: [], other: [], finished: [], total: 0 }, total: 0, tone: 'quiet',
  hub: { present: false, answering: false, downSince: null, unread: [], jarvis: null },
};

interface TabNotificationContextValue {
  /** The number on a pane's tab: `max(1, unread)` of a lit chat or terminal,
   *  0 for anything else (TAB-BADGE-01, PARITY-01). The active tab of the
   *  focused pane shows no number (TAB-BADGE-07): `isActive`. */
  getBadgeCount: (paneId: string, topicId?: string, isActive?: boolean) => number;
  /** The number on a project tab: its lit children. */
  getProjectBadgeCount: (projectPath: string) => number;
  /** WHO makes that number, in words: «2 to look at: Render · build». Empty
   *  when nothing is lit. */
  describeProjectBadge: (projectPath: string) => string;
  /** The lit subjects of Topics: the Topics part of the bell's ledger. */
  attentionSubjects: readonly ChromeSubject[];
  /** THE one number (Dock, tray, PWA badge, the bell and its «Ora» tab) and the rows behind it. */
  bell: BellLedger;
}

const TabNotificationContext = createContext<TabNotificationContextValue | null>(null);

export function TabNotificationProvider({ children }: { children: ReactNode }) {
  const tr = useT();
  const topics = useTopics();
  const terminalSessions = useTerminalSessions();
  const attention = useAttentionRows();

  const getBadgeCount = useCallback((paneId: string, topicId?: string, isActive?: boolean): number => {
    if (isActive) return 0;
    if (topicId) return attentionOf(attention, topicSubject(topicId)).count;
    const sid = paneId.startsWith('terminal:') ? getTerminalSessionFromPaneId(paneId) : null;
    if (sid) return attentionOf(attention, terminalSubject(sid)).count;
    return 0;
  }, [attention]);

  const channels = useProjectChannels();
  // Project tab badge = its lit children, computed centrally (no per-window
  // report-up). Children belong to a project via topic.projectPath or
  // terminal cwd: the same walk the sidebar's project row does.
  const getProjectBadgeCount = useCallback(
    (projectPath: string): number => projectAttention(attention, projectPath, topics, terminalSessions).count + channelsWithNews(channels.get(projectPath) ?? []).length,
    [attention, topics, terminalSessions, channels],
  );

  const describeProjectBadge = useCallback((projectPath: string): string => describeProjectAttention(
    [
      ...projectAttentionChildren(attention, projectPath, topics, terminalSessions),
      ...channelsWithNews(channels.get(projectPath) ?? []).map((channel) => ({ name: channelName(channel.name ?? '') || tr('channelRow.unnamed') })),
    ],
    { lookAt: (n) => tr('attention.project.lookAt', { n }), more: (n) => tr('attention.project.more', { n }) },
  ), [attention, topics, terminalSessions, channels, tr]);

  // THE BOARD'S WORK, in the same call. The tray is the only surface left when
  // the window is hidden, and it used to list only the chats waiting for a reply:
  // nothing about open cards. What waits on a person comes from the lit `task:`
  // rows the glyph and the board tab count (`boardLitCards`, steps included),
  // grouped by why they wait; the work in progress and the queue come from the
  // feed (`boardTasksStore`), the store of the "Board" sidebar row. WHAT enters
  // the menu (order, exclusions, title cut) is decided and tested in
  // `shared/tray-board`. Here it is read and shipped.
  const boardTasks = useBoardTasks();
  // The bell counts cards by the person rule: until it is in, it has none to count.
  const bellCards = usePersonRuleReady() ? boardTasks : NO_CARDS;
  const now = useMinuteClock(boardTasks.some((t) => t.status === 'in_progress' && !!t.workSince));
  const boardGroups = useMemo(() => {
    return trayBoardGroups(boardTasks, {
      lit: boardLitCards(attention, boardTasks, null).map((c) => ({ id: c.id, title: c.title, projectId: c.projectId ?? '', reason: c.reason })),
      // The same countdown the cards draw, from the same clock.
      runningSuffix: (t) => meterSentence(tr, cardWork(t), now),
    });
  }, [boardTasks, attention, tr, now]);
  // The agents by state, for the strip's left group: counted from the same rows.
  const agentStatesKey = useMemo(() => {
    const subjects = { working: 0, needsYou: 0, error: 0 };
    for (const key of attention.keys()) {
      const a = attentionOf(attention, key);
      if (a.tier === 'working') subjects.working += 1;
      else if (a.lit && !key.startsWith('task:')) {
        if (a.tier === 'needs-you') subjects.needsYou += 1;
        else if (a.tier === 'error') subjects.error += 1;
      }
    }
    return JSON.stringify(trayAgentStates(boardGroups, subjects));
  }, [attention, boardGroups]);
  // THE LIT SUBJECTS (ATTN-08, CHROME-COUNT-01): an archived chat never, no
  // history row, nothing window-local. They are the Topics part of the ledger
  // below, whose total the Dock, the tray, the PWA badge and the bell paint.
  const attentionSubjects = useMemo(() => chromeAttentionSubjects(attention, topics, terminalSessions), [attention, topics, terminalSessions]);
  // THE LEDGER: the Topics subjects above plus what the hub asks of the person,
  // as the rows of «Ora». Its total is the number every surface paints. The
  // hub's part comes from `BellHubSource` (rendered below, lazy); before it
  // lands the ledger is the Topics rows, as while the hub has not answered.
  const hubPart = useBellHubPart();
  const needsYou = useNeedsYou();
  const openQuestions = useAllOpenQuestions();
  const asked = useQuestionsToAnswer(useMemo(() => [...questionsOfLiveChats(openQuestions, topics), ...questionsOfCards(boardTasks)], [openQuestions, topics, boardTasks]));
  const named = useAsksByName();
  // A chat with a question open is in the list with that question.
  const byName = useMemo(() => new Map([...named].filter(([id]) => !asked.some((a) => a.question.topicId === id))), [named, asked]);
  // A string first: every attention frame rebuilds the count, and the rows wake only when a number changes.
  const questionsKey = JSON.stringify([...questionsByChat(asked, attention, (id) => !!topics[id] && !topics[id].archived, boardTasks, byName.keys())]);
  const questions = useMemo((): QuestionsByChat => new Map(JSON.parse(questionsKey)), [questionsKey]);
  // The agents' health problems: Topics' own, so they are listed with or without the hub.
  const { problems } = useSystemHealth();
  const projectNames = useProjectNames();
  const bell = useMemo((): BellLedger => {
    void projectNames;
    const model = inboxModel(attention, topics, terminalSessions, boardTasks, byName);
    const layout = bellLayout({
      model, hub: hubPart?.hub ?? NO_HUB, cards: bellCards, openQuestions: asked, health: problems ?? [],
      needsYou: needsYou.mode === 'needs-you' ? needsYou.rows : null,
    });
    return {
      model, layout, total: layout.total, tone: bellTone(layout),
      hub: hubPart
        ? { present: hubPart.present, answering: hubPart.answering, downSince: hubPart.downSince, unread: hubPart.unread, jarvis: hubPart.jarvis }
        : NO_LEDGER.hub,
    };
  }, [attention, topics, terminalSessions, boardTasks, hubPart, needsYou, asked, byName, problems, projectNames, bellCards]);
  const chromeCount = dockNumber(needsYou.mode, bell.total, needsYou.rows?.length ?? null);
  // The chat and terminal rows of the tray menu, from the subjects the glyph
  // counts, so the menu lists what the number says.
  const attentionItems = useMemo(
    () => trayChatItems(attentionSubjects, attention, topics, terminalSessions),
    [attentionSubjects, attention, topics, terminalSessions],
  );
  // ONE HAND WRITES THE DOCK (ATTN-08, WIN-1): the main window. Every window
  // computes the same number from the same frames, but two writers made the
  // Dock and the tray take the value of whichever wrote last. The main window
  // hidden in the tray keeps computing and writing: its store receives the
  // same frames. The shell refuses the call from any other window too.
  const writesTheDock = useMemo(() => isTauri && isMainWindow(), []);
  // Not before `attention:init`: the empty store of a reload wrote 0, then N, and the Dock flashed.
  const attentionReady = useAttentionStore((s) => s.ready);
  // Every machine Topics knows, as submenus of the tray. Only the hand that writes the tray reads them.
  const overview = useMachinesOverview(writesTheDock);
  const machinesKey = useMemo(() => JSON.stringify(trayMachines(overview?.machines ?? [], tr)), [overview, tr]);
  // What the agents at work are doing, the latest move (steadied by the dwell
  // rule): the tray's working glyph will draw it. Absent when nothing works.
  const action = useDominantAction();
  useEffect(() => {
    if (!writesTheDock || !attentionReady) return;
    void tauriInvoke('set_app_status', {
      count: chromeCount,
      items: attentionItems,
      groups: boardGroups,
      machines: JSON.parse(machinesKey),
      agents: JSON.parse(agentStatesKey),
      ...(action ? { action } : {}),
    }).catch(() => {});
  }, [writesTheDock, attentionReady, chromeCount, attentionItems, boardGroups, machinesKey, agentStatesKey, action]);

  // PWA / browser app badge (the Badging API, navigator.setAppBadge): the same
  // number. Not under Tauri, where the shell's dock badge is the one writer.
  // Feature-detected: no-op where the API is absent.
  useEffect(() => {
    if (isTauri || !attentionReady) return;
    const nav = typeof navigator !== 'undefined'
      ? (navigator as Navigator & {
          setAppBadge?: (n?: number) => Promise<void>;
          clearAppBadge?: () => Promise<void>;
        })
      : null;
    if (!nav?.setAppBadge) return;
    try {
      if (chromeCount > 0) void nav.setAppBadge(chromeCount).catch(() => {});
      else void nav.clearAppBadge?.().catch(() => {});
    } catch { /* Badging API can throw synchronously in locked-down webviews */ }
  }, [attentionReady, chromeCount]);

  // THE PHONE ALIGNS WHEN IT OPENS (ATTN-06, design section 6): a seen made on
  // the Mac while the PWA was closed left its delivered notifications on the
  // lock screen. At every `attention:init` (the open, every return to the
  // foreground: the socket reconnects) the page withdraws those whose subject
  // is no longer lit. iOS allows no silent push that would do it sooner.
  const ready = useAttentionStore((s) => s.ready);
  useEffect(() => {
    if (!ready || isTauri) return;
    void withdrawStaleNotifications(attention);
  }, [ready, attention]);

  const value = useMemo((): TabNotificationContextValue => ({
    getBadgeCount,
    getProjectBadgeCount,
    describeProjectBadge,
    attentionSubjects,
    bell,
  }), [getBadgeCount, getProjectBadgeCount, describeProjectBadge, attentionSubjects, bell]);

  return (
    <TabNotificationContext.Provider value={value}>
      <ChatQuestionsContext.Provider value={questions}>{children}</ChatQuestionsContext.Provider>
      {/* It draws nothing: if it does not arrive, the app around it stays. */}
      <LateNotice><BellHubSource /></LateNotice>
    </TabNotificationContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Context Provider + consumer-hook colocation; splitting the hook out would break the single-source-of-truth pairing and gains nothing at runtime
export function useTabNotifications(): TabNotificationContextValue {
  const ctx = useContext(TabNotificationContext);
  if (!ctx) {
    // Fallback for components outside provider — return no-op
    return {
      getBadgeCount: () => 0,
      getProjectBadgeCount: () => 0,
      describeProjectBadge: () => '',
      attentionSubjects: [],
      bell: NO_LEDGER,
    };
  }
  return ctx;
}

/**
 * Withdraws the delivered notifications whose subject is no longer lit, and
 * only those: the selector is `notificationsToWithdraw`, tested on its own.
 * Best-effort: no service worker, no permission, an API that throws, all mean
 * nothing to withdraw.
 */
async function withdrawStaleNotifications(rows: ReturnType<typeof useAttentionStore.getState>['rows']): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg?.getNotifications) return;
    for (const n of notificationsToWithdraw(await reg.getNotifications(), rows)) n.close();
  } catch { /* nothing delivered can be read here */ }
}
