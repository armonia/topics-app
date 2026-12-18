/**
 * An agent hit a login wall and asked the person to sign in (`request_login`).
 * The tab is brought forward, the window is raised so it catches the eye, and
 * when asked the topic is popped out into its own window first.
 *
 * Pure over injected effects, so the order is tested without a DOM or a shell;
 * `handleLoginRequestLive` wires the real surfaces.
 */
import { isTauri } from './shell/index';
import { tauriInvoke } from './shell/tauri';
import { popOutTopics, isTopicShownInMain, reattachTopicToMain } from './popOutTopic';
import { focusBrowserContextLive } from './focusBrowserContext';
import { isMainWindow } from './windowRole';

export interface LoginRequest {
  contextId: string;
  url: string;
  detached: boolean;
  topicId?: string;
}

export interface LoginRequestEffects {
  /** Brings the tab to the front wherever it lives (layout, task drawer, sheet). */
  focusTab(contextId: string): void;
  /** Pops the topic out into its own window. True when a window opened. */
  popOut(topicId: string): Promise<boolean>;
  /** True when the main window already shows the topic: no pop-out needed. */
  shownInMain?(topicId: string): boolean;
  /**
   * True in the main window. The frame reaches EVERY window, and each one that
   * popped the topic out opened its own window (card 92de2897: 1+1+2+4): only
   * the main window pops out.
   */
  isMain?(): boolean;
  /** Raises the main window above the others. */
  raiseWindow(): void;
}

export interface LoginRequestOutcome {
  detached: boolean;
}

export async function handleLoginRequest(req: LoginRequest, fx: LoginRequestEffects): Promise<LoginRequestOutcome> {
  fx.focusTab(req.contextId);
  // Raise first: a detached window born after it stays on top of the main one.
  fx.raiseWindow();
  // The chat is already in front of the person in the main window: tearing it
  // out would only strand its browser panes in a second window.
  const wantsPopOut = req.detached && !!req.topicId && fx.isMain?.() !== false && !fx.shownInMain?.(req.topicId);
  const detached = wantsPopOut && !!req.topicId ? await fx.popOut(req.topicId) : false;
  return { detached };
}

export function handleLoginRequestLive(req: LoginRequest): Promise<LoginRequestOutcome> {
  return handleLoginRequest(req, {
    focusTab: (contextId) => { void focusBrowserContextLive({ contextId, reopen: false }); },
    popOut: (topicId) => popOutTopics([topicId]),
    shownInMain: isTopicShownInMain,
    isMain: isMainWindow,
    raiseWindow: () => {
      if (isTauri) void tauriInvoke('window_focus_label', { label: 'main' }).catch(() => {});
      window.focus();
    },
  });
}

export interface LoginDone {
  contextId: string;
  topicId: string;
}

export interface LoginDoneEffects {
  /** True when THIS window is a detached window holding the topic. */
  holdsTopic(topicId: string): boolean;
  /** Asks the main window to open the topic; true once it shows it. */
  reattach(topicId: string): Promise<boolean>;
  /** Lets go of the topic here (closes its pane, or the window when it was the last). */
  release(topicId: string): void;
}

/**
 * The wait on a detached login ended (signed in, or the 30 minutes ran out):
 * the window that holds the topic brings it back to the main window, then
 * lets go of it. Every other window ignores the frame.
 */
export async function handleLoginDone(msg: LoginDone, fx: LoginDoneEffects): Promise<{ reattached: boolean }> {
  if (!msg.topicId || !fx.holdsTopic(msg.topicId)) return { reattached: false };
  const reattached = await fx.reattach(msg.topicId);
  if (reattached) fx.release(msg.topicId);
  return { reattached };
}

export function handleLoginDoneLive(
  msg: LoginDone,
  fx: Pick<LoginDoneEffects, 'holdsTopic' | 'release'>,
): Promise<{ reattached: boolean }> {
  return handleLoginDone(msg, { ...fx, reattach: reattachTopicToMain });
}
