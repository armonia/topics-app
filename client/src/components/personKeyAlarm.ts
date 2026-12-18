/**
 * The alarm for the person's signing key (card 023cba88).
 *
 * Writes to the server are signed by a key the shell keeps in the keychain.
 * When that key cannot be used the app still works, but its writes go out
 * unsigned: the person has to know, and has to be the one who decides to trust a
 * new key. So at start this asks the shell for its verdict and, if it is not
 * "ok", shows a long-lived toast with the remedy and its button. It also says
 * when the server's registered key changes (`person-key:changed`).
 *
 * It is a .ts on purpose and owns its own small toast root: it needs no change in
 * the app's component tree, so the person's alarm cannot be lost to a refactor of it.
 */
import { createElement, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@/lib/shell';
import { readPersonKeyStatus, replacePersonKey, type PersonKeyStatus } from '@/lib/shell/personKey';
import { subscribeFrames } from '@/lib/wsFrameBus';
import { useT } from '@/hooks/useT';
import { ToastOutlet, ToastProvider, useToast } from './Shared/Toast';

/** A day: the alarm stays until the person acts or closes it. */
const ALARM_MS = 24 * 60 * 60 * 1000;
const CHANGED_MS = 8000;

const MESSAGE_KEY = {
  mismatch: 'personKey.alarm.mismatch',
  missing: 'personKey.alarm.missing',
  keychain_error: 'personKey.alarm.keychain',
} as const;

function PersonKeyAlarm() {
  const tr = useT();
  const { warning, info } = useToast();
  // The handlers below outlive a render: they read the latest of these.
  const say = useRef({ tr, warning, info });
  useEffect(() => {
    say.current = { tr, warning, info };
  });

  useEffect(() => {
    let alive = true;
    const show = (status: PersonKeyStatus | null) => {
      if (!alive || !status || status.state === 'ok') return;
      const { tr: t, warning: warn } = say.current;
      const canReplace = status.state !== 'keychain_error';
      warn(t(MESSAGE_KEY[status.state]), ALARM_MS, {
        label: t(canReplace ? 'personKey.action.replace' : 'personKey.action.retry'),
        onClick: () => {
          // A retry is the only thing that asks the keychain again.
          void (canReplace ? replacePersonKey() : readPersonKeyStatus(true)).then(show);
        },
      });
    };
    // The verdict is the shell's: only the desktop app has a key to judge.
    if (isTauri) void readPersonKeyStatus().then(show);
    const off = subscribeFrames(
      (frame) => {
        const f = frame as { from?: string | null; to?: string | null };
        const { tr: t, info: notify } = say.current;
        const key = f.to == null ? 'personKey.changed.removed' : f.from == null ? 'personKey.changed.registered' : 'personKey.changed.replaced';
        notify(t(key), CHANGED_MS);
      },
      { types: ['person-key:changed'] },
    );
    return () => {
      alive = false;
      off();
    };
  }, []);

  return null;
}

let mounted = false;

/** Mounts the alarm once, in a root of its own that holds a fixed toast outlet. */
export function mountPersonKeyAlarm(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const start = () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    createRoot(host).render(
      createElement(ToastProvider, null, createElement(PersonKeyAlarm), createElement(ToastOutlet, { fixed: true })),
    );
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
