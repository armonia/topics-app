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
 * No key on this Mac AND none on the server is not an alarm: nothing was lost, one
 * was never registered. Then nothing shows at start, and the registration is offered
 * when an action is refused for want of the signature (`first_key`).
 *
 * Registering a key on macOS needs the paired phone (card b08e24b5): the app
 * shows the fingerprint it is registering while it asks again, and the phone,
 * told by `person-key:enroll-requested`, shows the same fingerprint with an
 * Approve and a Reject. A refusal sends nothing: the app's wait runs out.
 *
 * It is a .ts on purpose and owns its own small toast root: it needs no change in
 * the app's component tree, so the person's alarm cannot be lost to a refactor of it.
 */
import { Fragment, createElement, useCallback, useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { createRoot } from 'react-dom/client';
import { isTauri } from '@/lib/shell';
import { apiFetch } from '@/lib/shell/net';
import {
  approvePersonKey,
  dismissEnrollNeed,
  enrollPersonKey,
  neverEnrolled,
  readPersonKeyStatus,
  replacePersonKey,
  requestPersonKeyCode,
  subscribeEnrollNeed,
  type EnrollNeed,
  type PersonKeyStatus,
} from '@/lib/shell/personKey';
import { subscribeFrames } from '@/lib/wsFrameBus';
import { useT } from '@/hooks/useT';
import { Button } from '@/ui/primitives/Button';
import { ConfirmDialog } from '@/ui/primitives/Dialog';
import { ToastOutlet, ToastProvider, useToast } from './Shared/Toast';

const CHANGED_MS = 8000;

const NEED_KEY = {
  code: 'personKey.need.code',
  no_channel: 'personKey.need.channel',
  phone: 'personKey.need.phone',
  phone_expired: 'personKey.need.phoneExpired',
  first_key: 'personKey.need.first',
} as const;

const FINGERPRINT = /^[0-9a-f]{16}$/;

/** `abcd ef01 2345 6789`: four groups, compared at a glance on the Mac and on the phone. */
function groupFingerprint(fingerprint: string): string {
  return fingerprint.replace(/(.{4})(?=.)/g, '$1 ');
}

const MESSAGE_KEY = {
  mismatch: 'personKey.alarm.mismatch',
  missing: 'personKey.alarm.missing',
  keychain_error: 'personKey.alarm.keychain',
} as const;

function PersonKeyAlarm() {
  const tr = useT();
  const { info } = useToast();
  const [alarm, setAlarm] = useState<PersonKeyStatus | null>(null);
  const [need, setNeed] = useState<EnrollNeed>(null);
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  // The fingerprint a key asks the phone to approve (`person-key:enroll-requested`), shown on another device.
  const [request, setRequest] = useState<string | null>(null);
  const show = useCallback((status: PersonKeyStatus | null) => {
    if (status) setAlarm(status.state === 'ok' ? null : status);
  }, []);
  // The frame handler outlives a render: it reads the latest of these.
  const [banner, setBanner] = useState<HTMLDivElement | null>(null);
  const say = useRef({ tr, info });
  useEffect(() => {
    say.current = { tr, info };
  });

  useEffect(() => {
    // The verdict is the shell's: only the desktop app has a key to judge.
    if (isTauri) {
      void readPersonKeyStatus().then(async (status) => {
        if (!(await neverEnrolled(apiFetch, status))) show(status);
      });
    }
    const offNeed = subscribeEnrollNeed(setNeed);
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
    // The desktop app that registers the key is the one asking: only another device approves it.
    const offRequest = isTauri
      ? () => {}
      : subscribeFrames(
          (frame) => {
            const fingerprint = (frame as { fingerprint?: unknown }).fingerprint;
            if (typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)) setRequest(fingerprint);
          },
          { types: ['person-key:enroll-requested'] },
        );
    return () => {
      off();
      offNeed();
      offRequest();
    };
  }, [show]);

  const visible = (alarm != null && alarm.state !== 'ok') || need != null;
  // The banner takes room in the layout: the app root pads itself by this height
  // (`--person-key-alarm-h`, read in App.tsx), so the sidebar head starts below it.
  useEffect(() => {
    const el = banner;
    const root = document.documentElement;
    if (!visible || !el) {
      root.style.removeProperty('--person-key-alarm-h');
      return;
    }
    const publish = () => root.style.setProperty('--person-key-alarm-h', `${el.offsetHeight}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty('--person-key-alarm-h');
    };
  }, [visible, banner]);

  const approval =
    request == null
      ? null
      : createElement(ConfirmDialog, {
          title: tr('personKey.approve.title'),
          body: createElement(
            Fragment,
            null,
            tr('personKey.approve.body'),
            createElement(
              'code',
              { 'data-testid': 'person-key-approve-fingerprint', className: 'mt-3 block font-mono text-body-lg tracking-wider text-app-text' },
              groupFingerprint(request),
            ),
          ),
          confirmLabel: tr('personKey.approve.confirm'),
          cancelLabel: tr('personKey.approve.reject'),
          onConfirm: () => {
            const fingerprint = request;
            setRequest(null);
            void approvePersonKey(apiFetch, fingerprint).then((ok) => info(tr(ok ? 'personKey.approve.done' : 'personKey.approve.failed'), CHANGED_MS));
          },
          // Nothing to tell the server: without the approval the app's wait runs out by itself.
          onCancel: () => setRequest(null),
        });
  return createElement(Fragment, null, renderBanner(), approval);

  function renderBanner() {
    if (need != null) {
      const confirm = () => void enrollPersonKey(apiFetch, code.trim()).then(() => setCode(''));
      return createElement(
        'div',
        {
          ref: setBanner,
          role: 'alert',
          'data-testid': 'person-key-alarm',
          className: 'fixed inset-x-0 top-0 z-[10000] flex flex-wrap items-center gap-2 px-3 py-2 border-b border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100 text-mini font-medium shadow-lg',
        },
        createElement(ShieldAlert, { size: 14, className: 'flex-shrink-0' }),
        createElement('span', { 'data-testid': 'person-key-alarm-text', className: 'flex-1 min-w-0 break-words' }, tr(NEED_KEY[need.kind], { fingerprint: groupFingerprint(need.fingerprint) })),
        need.kind === 'first_key'
          ? createElement(
              Fragment,
              null,
              createElement(Button, {
                variant: 'ghost',
                size: 'sm',
                testId: 'person-key-register-first',
                className: 'flex-shrink-0 !text-amber-900 underline dark:!text-amber-100',
                onClick: () => void enrollPersonKey(apiFetch).then((ok) => { if (!ok) info(tr('personKey.first.failed'), CHANGED_MS); }),
                children: tr('personKey.action.register'),
              }),
              createElement(Button, {
                variant: 'ghost',
                size: 'sm',
                testId: 'person-key-not-now',
                className: 'flex-shrink-0 !text-amber-900 dark:!text-amber-100',
                onClick: dismissEnrollNeed,
                children: tr('personKey.action.notNow'),
              }),
            )
          : null,
        need.kind === 'phone_expired'
          ? createElement(Button, {
              variant: 'ghost',
              size: 'sm',
              testId: 'person-key-ask-again',
              className: 'flex-shrink-0 !text-amber-900 underline dark:!text-amber-100',
              onClick: () => void enrollPersonKey(apiFetch),
              children: tr('personKey.action.askAgain'),
            })
          : null,
        need.kind === 'code' && !sent
          ? createElement(Button, {
              variant: 'ghost',
              size: 'sm',
              testId: 'person-key-send-code',
              className: 'flex-shrink-0 !text-amber-900 underline dark:!text-amber-100',
              onClick: () => void requestPersonKeyCode(apiFetch).then((ok) => setSent(ok)),
              children: tr('personKey.action.sendCode'),
            })
          : null,
        need.kind === 'code' && sent
          ? createElement('input', {
              'data-testid': 'person-key-code-input',
              inputMode: 'numeric',
              maxLength: 6,
              value: code,
              placeholder: '000000',
              'aria-label': tr('personKey.need.codeLabel'),
              onChange: (e: { target: { value: string } }) => setCode(e.target.value.replace(/\D/g, '')),
              className: 'w-24 rounded border border-amber-400 bg-white/70 px-2 py-1 text-mini text-amber-950 dark:bg-black/30 dark:text-amber-50',
            })
          : null,
        need.kind === 'code' && sent
          ? createElement(Button, {
              variant: 'ghost',
              size: 'sm',
              testId: 'person-key-confirm-code',
              className: 'flex-shrink-0 !text-amber-900 underline dark:!text-amber-100',
              onClick: confirm,
              children: tr('personKey.action.confirmCode'),
            })
          : null,
      );
    }
    if (!alarm || alarm.state === 'ok') return null;
    const canReplace = alarm.state !== 'keychain_error';
    return createElement(
      'div',
      {
        ref: setBanner,
        role: 'alert',
        'data-testid': 'person-key-alarm',
        className: 'fixed inset-x-0 top-0 z-[10000] flex items-start gap-2 px-3 py-2 border-b border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100 text-mini font-medium shadow-lg',
      },
      createElement(ShieldAlert, { size: 14, className: 'flex-shrink-0 mt-0.5' }),
      createElement('span', { 'data-testid': 'person-key-alarm-text', className: 'flex-1 min-w-0 break-words' }, tr(MESSAGE_KEY[alarm.state])),
      createElement(
        Button,
        {
          variant: 'ghost',
          size: 'sm',
          testId: 'person-key-alarm-action',
          className: 'flex-shrink-0 !text-amber-900 underline hover:!bg-amber-900/10 dark:!text-amber-100 dark:hover:!bg-white/15',
          // A retry is the only thing that asks the keychain again.
          onClick: () => void (canReplace ? replacePersonKey() : readPersonKeyStatus(true)).then(show),
          children: tr(canReplace ? 'personKey.action.replace' : 'personKey.action.retry'),
        },
      ),
    );
  }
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
