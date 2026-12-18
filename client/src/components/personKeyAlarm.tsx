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
import { createElement, useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@/lib/shell';
import { readPersonKeyStatus, replacePersonKey, type PersonKeyStatus } from '@/lib/shell/personKey';
import { subscribeFrames } from '@/lib/wsFrameBus';
import { useT } from '@/hooks/useT';
import { ToastOutlet, ToastProvider, useToast } from './Shared/Toast';

const CHANGED_MS = 8000;

const MESSAGE_KEY = {
  mismatch: 'personKey.alarm.mismatch',
  missing: 'personKey.alarm.missing',
  keychain_error: 'personKey.alarm.keychain',
} as const;

// eslint-disable-next-line react-refresh/only-export-components -- the file mounts its own root; there is no HMR boundary to keep
function PersonKeyAlarm() {
  const tr = useT();
  const { info } = useToast();
  const [alarm, setAlarm] = useState<PersonKeyStatus | null>(null);
  // The handlers below outlive a render: they read the latest of these.
  const retryRef = useRef<(s: PersonKeyStatus | null) => void>(() => {});
  const say = useRef({ tr, info });
  useEffect(() => {
    say.current = { tr, info };
  });

  useEffect(() => {
    let alive = true;
    const show = (status: PersonKeyStatus | null) => {
      if (!alive || !status) return;
      setAlarm(status.state === 'ok' ? null : status);
    };
    retryRef.current = show;
    // The verdict is the shell's: only the desktop app has a key to judge.
    if (isTauri) void readPersonKeyStatus().then(show);
    const off = subscribeFrames(
      (frame) => {
        const f = frame as { from?: string | null; to?: string | null };
        const { tr: t, info: notify } = say.current;
        if (f.to != null) setAlarm(null);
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

  if (!alarm || alarm.state === 'ok') return null;
  const canReplace = alarm.state !== 'keychain_error';
  return (
    <div
      role="alert"
      data-testid="person-key-alarm"
      className="fixed inset-x-0 top-0 z-[10000] flex items-start gap-2 px-3 py-2 bg-amber-600 text-white text-mini font-medium shadow-lg"
    >
      <ShieldAlert size={14} className="flex-shrink-0 mt-0.5" />
      <span data-testid="person-key-alarm-text" className="flex-1 min-w-0 break-words">{tr(MESSAGE_KEY[alarm.state])}</span>
      <button
        data-testid="person-key-alarm-action"
        onClick={() => {
          // A retry is the only thing that asks the keychain again.
          void (canReplace ? replacePersonKey() : readPersonKeyStatus(true)).then(retryRef.current);
        }}
        className="flex-shrink-0 px-1.5 py-0.5 -my-0.5 rounded font-semibold underline underline-offset-2 decoration-white/40 hover:bg-white/15 transition-colors"
      >
        {tr(canReplace ? 'personKey.action.replace' : 'personKey.action.retry')}
      </button>
    </div>
  );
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
