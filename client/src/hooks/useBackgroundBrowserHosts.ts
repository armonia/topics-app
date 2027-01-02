import { useEffect } from 'react';
import type { WSMessage } from '../types';
import { isTauri } from '../lib/shell';
import { currentWindowLabel, tauriInvoke } from '../lib/shell/tauri';
import { serverWsBase } from '../lib/shell/net';
import { isMainWindow } from '../lib/windowRole';
import { browserClientId } from '../lib/browserClientId';
import { normalizeUrl } from '../lib/browserNavUrl';
import { loadTopicWindowStore } from '../components/Browser/topicBrowserWindowLazy';
import { fileOrderedChatPage } from '../components/Browser/agentPageFiling';
import {
  endTurnOfPage, getOffScreenPages, holdOffScreenPage, markPageMirrored, releaseOffScreenPages, subscribeOffScreenPages,
  touchOffScreenPage,
} from '../state/offScreenAgentPages';
import { asAgent, notePagePlace } from '../state/pageAudio';
import { signalsActions } from '../state/signals';
import { startNativeExecutorSocket, type NativeExecutorSocketRun } from './nativeExecutorSocket';
import { BACKGROUND_HOST_PARAM, type BackgroundHostKind } from '../../../shared/browser-ws-messages';

/** A page opened a moment ago has its address and title by now. */
const FIRST_READ_MS = 2_000;

/**
 * The main window hosts the native pages of `offScreenAgentPages`
 * (`lib/shell/backgroundPaneHost`). Loaded with the first one: most sessions
 * never get any, and this hook sits in the entry chunk.
 */
const loadHosts = async () => {
  const [{ createBackgroundPaneHosts, navigateHostedPage, pageText }, { executeOnFrontWindow }, { createPaneDomHost }] = await Promise.all([
    import('../lib/shell/backgroundPaneHost'),
    import('../lib/shell/tauriBrowserOps'),
    import('../lib/shell/paneDomHost'),
  ]);
  const readers = new Map<string, () => Promise<void>>();
  return createBackgroundPaneHosts({
    invoke: tauriInvoke,
    windowLabel: () => currentWindowLabel() ?? 'main',
    onLost: (contextId) => releaseOffScreenPages((p) => p.contextId === contextId),
    startSocket: ({ contextId, card }, seat) => {
      let run: NativeExecutorSocketRun | null = null;
      // Another device can watch the page here as it does in a pane.
      const mirror = createPaneDomHost(contextId, {
        sendText: (text) => run?.sendText(text),
        navigate: (action, target) => {
          void navigateHostedPage({
            invoke: tauriInvoke,
            onNavigated: (url) => {
              if (url) mirror?.notePage({ url, title: '' });
              setTimeout(() => { void readers.get(contextId)?.(); }, FIRST_READ_MS);
            },
          }, contextId, action, target);
        },
        onRecordingChange: (on) => markPageMirrored(contextId, on),
        setViewport: seat.setViewport,
      });
      const ask = (js: string) => tauriInvoke('browser_eval_js', { id: contextId, js }).then(pageText, () => '');
      const readPage = async (): Promise<void> => {
        const url = await ask('location.href');
        const title = await ask('document.title');
        if (!/^(https?|file|data):/.test(url)) return;
        notePagePlace(contextId, url);
        mirror?.notePage({ url, title });
        const page = getOffScreenPages().find((p) => p.contextId === contextId);
        if (page && !page.card) (await loadTopicWindowStore()).topicBrowserWindow.updateSheet(page.topicId, contextId, { url, title });
      };
      readers.set(contextId, readPage);
      const firstRead = setTimeout(() => { void readPage(); }, FIRST_READ_MS);
      const kind: BackgroundHostKind = card ? 'card' : 'filed';
      const busy = (on: boolean) => signalsActions.setBrowserBusy(`browser:${contextId}`, on);
      const socket = startNativeExecutorSocket({
        url: `${serverWsBase()}/ws/browser/${encodeURIComponent(contextId)}?client=${encodeURIComponent(browserClientId())}&${BACKGROUND_HOST_PARAM}=${kind}`,
        host: mirror ?? undefined,
        runOp: seat.runOp,
        onAgentActive: busy,
        onRejected: seat.onRejected,
      });
      run = socket;
      return {
        ...socket,
        stop: () => {
          clearTimeout(firstRead);
          readers.delete(contextId);
          markPageMirrored(contextId, false);
          busy(false);
          socket.stop();
        },
      };
    },
    runOp: async (contextId, tool, args, pageUrl) => {
      touchOffScreenPage(contextId);
      const outcome = await asAgent(contextId, tool, args, () => executeOnFrontWindow(contextId, tool, args, tauriInvoke, pageUrl));
      void readers.get(contextId)?.();
      // Once more: a click or a submit navigates after the op has answered, and
      // the sheet's address is what the page is rebuilt from.
      setTimeout(() => { void readers.get(contextId)?.(); }, FIRST_READ_MS);
      return outcome;
    },
  });
};

/** An order of the server, handed over by the Rust shell (`browser_background.rs`). */
type BackgroundPageOrder =
  | { op: 'host'; contextId: string; url: string; agentTopicId?: string; chatTopicId?: string }
  | { op: 'rest'; contextId: string; expired?: boolean }
  | { op: 'release'; contextId: string; keepPage?: boolean };

export function useBackgroundBrowserHosts(onWSMessage: (handler: (msg: WSMessage) => void) => () => void): void {
  useEffect(() => {
    if (!isTauri || !isMainWindow()) return;
    let hosts: Awaited<ReturnType<typeof loadHosts>> | null = null;
    let loading: ReturnType<typeof loadHosts> | null = null;
    const load = () => (loading ??= loadHosts().then((h) => (hosts = h)));
    // At once when loaded: a page on its way to a pane is let go in the same tick.
    const follow = (): void => {
      if (hosts) hosts.follow(getOffScreenPages());
      else if (getOffScreenPages().length) void load().then((h) => h.follow(getOffScreenPages()));
    };
    follow();
    const stopFollowing = subscribeOffScreenPages(follow);

    const onOrder = (event: Event): void => {
      const order = (event as CustomEvent<BackgroundPageOrder>).detail;
      // `keepPage`: the shell's hold ended, and the page only had its turn end.
      if (order.op === 'release' && !order.keepPage) {
        releaseOffScreenPages((p) => p.contextId === order.contextId);
        return;
      }
      if (order.op === 'rest' || order.op === 'release') {
        void endTurnOfPage(order.contextId, order.op === 'rest' && !!order.expired).then((waits) => {
          if (waits) hosts?.rest(order.contextId);
        });
        return;
      }
      const { contextId, agentTopicId, chatTopicId } = order;
      const known = getOffScreenPages().find((p) => p.contextId === contextId);
      touchOffScreenPage(contextId);
      // Asked again: the server lost its executor, so it has to register afresh.
      if (known) {
        void load().then((h) => h.host(known)).catch(() => {});
        return;
      }
      if (!chatTopicId) {
        holdOffScreenPage({ topicId: contextId, contextId, url: normalizeUrl(order.url), card: { agentTopicId } });
      } else if (!fileOrderedChatPage({ chatTopicId, contextId, url: order.url })) {
        // Nothing will mount it: the shell stops staying awake for it now.
        void tauriInvoke('browser_background_hold', { id: contextId, hold: false }).catch(() => {});
      }
    };
    window.addEventListener('topics:background-page', onOrder);

    const stopMessages = onWSMessage((msg) => {
      if (msg.type !== 'task:deleted') return;
      const prefixes = (msg.taskIds?.length ? msg.taskIds : [msg.taskId]).map((id) => `task-${id.slice(0, 8)}-`);
      releaseOffScreenPages((p) => prefixes.some((prefix) => p.contextId.startsWith(prefix)));
    });
    return () => {
      stopFollowing();
      stopMessages();
      window.removeEventListener('topics:background-page', onOrder);
    };
  }, [onWSMessage]);
}
