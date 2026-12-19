/**
 * The live wiring of the login handlers: the real tab focus, pop-out, window
 * role and reattach. The rules themselves are in `loginRequestCore.ts`.
 */
import { isTauri } from './shell/index';
import { tauriInvoke } from './shell/tauri';
import { popOutTopics, isTopicShownInMain, reattachTopicToMain } from './popOutTopic';
import { focusBrowserContextLive } from './focusBrowserContext';
import { isMainWindow } from './windowRole';
import {
  handleLoginDone,
  handleLoginRequest,
  type LoginDone,
  type LoginDoneEffects,
  type LoginRequest,
  type LoginRequestOutcome,
} from './loginRequestCore';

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

export function handleLoginDoneLive(
  msg: LoginDone,
  fx: Pick<LoginDoneEffects, 'holdsTopic' | 'release'>,
): Promise<{ reattached: boolean }> {
  return handleLoginDone(msg, { ...fx, reattach: reattachTopicToMain });
}
