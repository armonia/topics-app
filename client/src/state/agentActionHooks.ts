/**
 * The action facade: WHAT a working subject is doing, for the loader.
 *
 * Kept out of `signals.ts` so the store module stays under its size ceiling:
 * this module reads both stores, `signals.ts` reads only the action store's
 * tool names (the agents' rows tell a wait on work by them) and none of the
 * hooks here. Callers import the hooks from this module.
 */
import { useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isToolWaitName, type AgentAction } from '../../../shared/agent-action';
import { useTopics, useTerminalSessions } from '../contexts/TopicsContext';
import { rollupAction, subjectActionFrom, useAgentActionStore, type ActionEntry } from './agentActions';
import { useTaskTopicId } from './taskSessions';
import { useTopicAtWork } from './childWork';
import { loaderStateFor, subjectLoaderState, type LoaderState } from '../components/Layout/loaderState';
import {
  terminalBelongsToProject,
  useProjectAwaitingInput,
  useProjectLoading,
  useProjectWork,
  useSignalsStore,
  useTerminalWork,
  useTerminalBackgroundTasks,
  useTerminalLoading,
  useTopicAwaitingInput,
  useTopicBackgroundTasks,
  useTopicLoading,
  useTopicWaitingOn,
} from './signals';
import { topicList } from '../lib/topicList';
import { isInProject } from './projectRoots';

// The loading hooks of `signals.ts` say WHETHER a subject works; these say which action
// it is doing, so the loader plays the right movement. Each returns undefined
// exactly when its loading twin says the subject does not work, so a caller
// can read either and never see a glyph with no action or an action with no
// glyph. The live action comes from `agentActions` (dwell-steadied); the
// precedence (wait, live, phase, background job) is `subjectActionFrom`.

/** The action of a chat, or undefined when it does not work. */
export function useTopicAction(topicId: string | undefined): AgentAction | undefined {
  // At work by the same rule as its tab: a turn, its left-running work, or its agents.
  const { atWork, agents } = useTopicAtWork(topicId);
  const turnOpen = useTopicLoading(topicId);
  const waiting = useTopicAwaitingInput(topicId);
  const tasks = useTopicBackgroundTasks(topicId);
  const live = useAgentActionStore((s) => (topicId ? s.actions.get(topicId)?.action : undefined));
  const fromPhase = useSignalsStore((s) => (topicId ? s.sessionActivity.get(topicId)?.action : undefined));
  // No turn open and agents at work under it: they are what moves, whatever else it waits on.
  if (agents > 0 && !turnOpen && !waiting) return 'delegate';
  return subjectActionFrom({ inProgress: atWork, turnOpen, waiting, live, fromPhase, tasks });
}

/**
 * The action of a terminal, or undefined when it does not work. A terminal
 * busy on pty output alone (a plain shell, or a Claude Code session whose
 * phase is not known yet) is running a command.
 */
export function useTerminalAction(sessionId: string | undefined): AgentAction | undefined {
  const inProgress = useTerminalLoading(sessionId);
  const tasks = useTerminalBackgroundTasks(sessionId);
  const live = useAgentActionStore((s) => (sessionId ? s.actions.get(sessionId)?.action : undefined));
  const { phaseActive, ptyOnly } = useSignalsStore(useShallow((s) => ({
    phaseActive: !!sessionId && s.claudePhaseActiveTermIds.has(sessionId),
    ptyOnly: !!sessionId && s.terminalBusyIds.has(sessionId)
      && !s.claudePhaseActiveTermIds.has(sessionId) && !s.claudePhaseRestingTermIds.has(sessionId),
  })));
  if (ptyOnly && !live) return 'run';
  return subjectActionFrom({ inProgress, turnOpen: phaseActive, waiting: false, live, tasks });
}

/**
 * The action of a project folder: the rollup of its working children (the
 * same child walk as `useProjectLoading`). A child waiting for the person makes
 * it `wait`; otherwise the child that changed action most recently speaks.
 */
export function useProjectAction(projectPath: string | undefined): AgentAction | undefined {
  const loading = useProjectLoading(projectPath);
  const waiting = useProjectAwaitingInput(projectPath);
  const topics = useTopics();
  const terminalSessions = useTerminalSessions();
  const { live, hydrated, phaseActive } = useSignalsStore(useShallow((s) => ({
    live: s.liveStreamTopics,
    hydrated: s.hydratedStreamTopics,
    phaseActive: s.claudePhaseActiveTermIds,
  })));
  // The working children's keys, joined: a string, so the selector below only
  // changes identity when the set of children does.
  const childKeys = useMemo(() => {
    if (!projectPath || !loading || waiting) return '';
    const keys: string[] = [];
    for (const t of topicList(topics)) {
      if (isInProject(t.projectPath, projectPath) && (live.has(t.id) || hydrated.has(t.id))) keys.push(t.id);
    }
    for (const ts of terminalSessions) {
      if (ts.type === 'shell' || !ts.cwd || !terminalBelongsToProject(ts.cwd, projectPath)) continue;
      if (phaseActive.has(ts.id)) keys.push(ts.id);
    }
    return keys.join('\n');
  }, [projectPath, loading, waiting, topics, terminalSessions, live, hydrated, phaseActive]);
  // A primitive out of the action store: a folder redraws when ITS rollup
  // changes, not on every action change of every subject in the app.
  const rolled = useAgentActionStore(useCallback((s: { actions: ReadonlyMap<string, ActionEntry> }) => {
    if (!childKeys) return undefined;
    const children: ActionEntry[] = [];
    for (const key of childKeys.split('\n')) {
      const e = s.actions.get(key);
      if (e) children.push(e);
    }
    return rollupAction(children);
  }, [childKeys]));
  if (!projectPath || !loading) return undefined;
  if (waiting) return 'wait';
  return rolled ?? 'think';
}

/**
 * The action of a board card: the one of the chat its agent works in
 * (`assignedTopicId`, read through the task index). undefined for a card no
 * agent works on right now.
 */
export function useTaskAction(taskId: string | undefined): AgentAction | undefined {
  return useTopicAction(useTaskTopicId(taskId));
}

/**
 * The action the tray shows: the most recent among every subject at work
 * (an open chat turn, a Claude Code terminal in an active phase). undefined
 * when nothing works.
 */
export function useDominantAction(): AgentAction | undefined {
  const actions = useAgentActionStore((s) => s.actions);
  const { live, hydrated, phaseActive } = useSignalsStore(useShallow((s) => ({
    live: s.liveStreamTopics,
    hydrated: s.hydratedStreamTopics,
    phaseActive: s.claudePhaseActiveTermIds,
  })));
  return useMemo(() => {
    const working: ActionEntry[] = [];
    for (const [key, e] of actions) {
      if (live.has(key) || hydrated.has(key) || phaseActive.has(key)) working.push(e);
    }
    return rollupAction(working, { waitWins: false });
  }, [actions, live, hydrated, phaseActive]);
}

// ---- Loader states -----------------------------------------------------------
//
// WHICH GLYPH a subject draws (`loaderState.ts`): working, pending or waiting.
// The rule is `subjectLoaderState`. The `wait` ACTION is the person's turn (a
// question, a plan to approve, a permission): amber, never indigo. A turn open
// on a tool that waits on work (`wait_for_process`, `wait_for_agent`,
// `wait_for_condition`) is told by the tool's NAME, which the action does not
// carry (`wait_for_process` is `run`): that one is `pending`, like a closed
// turn waiting on work it is known to have.

/** The name of the tool a subject runs: the chat's stream frame, else its hook phase. */
function useSubjectTool(id: string | undefined): string | undefined {
  const fromStream = useAgentActionStore((s) => (id ? s.tools.get(id) : undefined));
  const fromPhase = useSignalsStore((s) => (id ? s.sessionActivity.get(id)?.tool : undefined));
  return fromStream ?? fromPhase;
}

/** The loader state of a chat: its turn, the work its closed turn waits on, its agents. */
export function useTopicLoaderState(topicId: string | undefined): LoaderState | null {
  const turnOpen = useTopicLoading(topicId);
  const needsYou = useTopicAwaitingInput(topicId);
  const { atWork, agents } = useTopicAtWork(topicId);
  const tasks = useTopicBackgroundTasks(topicId);
  const action = useTopicAction(topicId);
  const tool = useSubjectTool(topicId);
  return subjectLoaderState({ turnOpen, needsYou, action, tool, atWork, knownWork: tasks.length > 0 || agents > 0 });
}

/** The loader state of a terminal: its pty or phase produces, or its closed turn waits on its tasks. */
export function useTerminalLoaderState(sessionId: string | undefined): LoaderState | null {
  const { active, pending } = useTerminalWork(sessionId);
  const action = useTerminalAction(sessionId);
  const tool = useSubjectTool(sessionId);
  // `pending` here is already work it is known to wait on (its closed turn's tasks).
  return subjectLoaderState({ turnOpen: active, needsYou: false, action, tool, atWork: pending, knownWork: pending });
}

/**
 * The loader state of a project folder, the rollup of its children: one that
 * waits for you makes it wait for you; else one that produces makes it work
 * (a child parked on a wait tool does not produce); else one that waits on its
 * work makes it pending.
 */
export function useProjectLoaderState(projectPath: string | undefined): LoaderState | null {
  const { active, pending } = useProjectWork(projectPath);
  const waiting = useProjectAwaitingInput(projectPath);
  const phaseTools = useSignalsStore((s) => s.sessionActivity);
  const { anyBusy, personWait } = useAgentActionStore(useShallow(useCallback((s: { actions: ReadonlyMap<string, ActionEntry>; tools: ReadonlyMap<string, string> }) => {
    let busy = false;
    let person = false;
    for (const key of active ? active.split('\n') : []) {
      if (s.actions.get(key)?.action === 'wait') person = true;
      else if (!isToolWaitName(s.tools.get(key) ?? phaseTools.get(key)?.tool)) busy = true;
    }
    return { anyBusy: busy, personWait: person };
  }, [active, phaseTools])));
  return loaderStateFor({ inProgress: anyBusy || personWait, waiting: waiting || personWait, pending: pending || active !== '' });
}

/**
 * What a chat waiting on its work waits on, as an i18n key (a sub-agent, a
 * process): the closed turn's work (`useTopicWaitingOn`), else the wait tool
 * its open turn sits on, else the bare pending word. The Agents pane and the
 * agents-and-jobs level say it beside the indigo glyph.
 */
export function usePendingReasonKey(topicId: string | undefined): string {
  const on = useTopicWaitingOn(topicId);
  const tool = useSubjectTool(topicId);
  const byTool = !isToolWaitName(tool) ? null : /agent/i.test(tool ?? '') ? 'subagent' : /process/i.test(tool ?? '') ? 'process' : null;
  const what = on ?? byTool;
  return what && what !== 'resuming' ? `topic.waitLine.${what}` : 'agents.state.pending';
}
