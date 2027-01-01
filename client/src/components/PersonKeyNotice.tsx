/**
 * The person's signing key, when it needs the person (PERSONKEY-ALARM-01).
 *
 * Two surfaces, both already in the app. One of the system notices (`SystemNotice`):
 * a short title, one line, one action and a close button. And a dialog, opened by that action, that walks the
 * registration: the wait for the phone, how it ended, another try.
 *
 * NOTHING IS ASKED WITHOUT A GESTURE. The start only looks (`checkKeyAtStart`): an app whose key was never
 * registered used to call the phone at every launch, and left "the phone did not approve" across the top of the
 * window with no way to close it (22/12). Closing the dialog stops the wait.
 *
 * On another device (the paired phone, a browser) this same component shows the request to approve.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { isTauri } from '@/lib/shell';
import { apiFetch } from '@/lib/shell/net';
import {
  approvePersonKey,
  checkKeyAtStart,
  dismissEnrollNeed,
  dropOfferIfRegistered,
  enrollPersonKey,
  requestPersonKeyCode,
  subscribeEnrollNeed,
  type EnrollNeed,
  type KeyAlarm,
} from '@/lib/shell/personKey';
import { PERSON_KEY_FRAMES, type keepKeyFrames } from '@/lib/personKeyFrames';
import { subscribeFrames } from '@/lib/wsFrameBus';
import { useT } from '@/hooks/useT';
import { Button } from '@/ui/primitives/Button';
import { TextField } from '@/ui/primitives/Field';
import { ConfirmDialog } from './Shared/ConfirmDialog';
import { Dialog } from './Shared/Dialog';
import { SystemNotice } from './System/SystemNotice';
import { Spinner } from './Shared/Spinner';
import { useToast } from './Shared/Toast';

const CHANGED_MS = 8000;
const FINGERPRINT = /^[0-9a-f]{16}$/;

/** The key's short name on a line of its own, in groups of four: compared at a glance on the two screens. */
function Fingerprint({ value, label, testId }: { value: string; label: string; testId: string }) {
  return (
    <div className="mt-3 rounded-lg bg-app-inset px-3 py-2">
      <div className="text-compact text-app-text-secondary">{label}</div>
      <div data-testid={testId} className="font-mono text-body-lg tracking-wider text-app-text">
        {value.replace(/(.{4})(?=.)/g, '$1 ')}
      </div>
    </div>
  );
}

/** The registration, from the gesture to its end. `step` is where it is now. */
function EnrollDialog({ step, fingerprint, onRetry, onCode, onClose }: {
  step: 'working' | 'failed' | 'phone' | 'phone_expired' | 'code' | 'no_channel';
  fingerprint: string;
  onRetry: () => void;
  onCode: (code: string) => void;
  onClose: () => void;
}) {
  const tr = useT();
  const [sent, setSent] = useState(false);
  const [code, setCode] = useState('');
  const canRetry = step === 'phone_expired' || step === 'failed';
  return (
    <Dialog
      width="ask"
      title={tr(`personKey.${step}.title`)}
      closeLabel={tr('personKey.action.close')}
      onClose={onClose}
      // Reopened, it would send another code: the one being typed is lost.
      unsaved={step === 'code' && code !== ''}
      footer={(close) => (
        <>
          <Button size="lg" onClick={close} testId="person-key-close">{tr('personKey.action.close')}</Button>
          {canRetry && <Button size="lg" variant="primary" mainKey="enter" onClick={onRetry} testId="person-key-retry">{tr('personKey.action.retry')}</Button>}
          {step === 'code' && (sent
            ? <Button size="lg" variant="primary" mainKey="enter" onClick={code.length === 6 && (() => onCode(code))} testId="person-key-confirm-code">{tr('personKey.code.confirm')}</Button>
            : <Button size="lg" variant="primary" mainKey="enter" onClick={() => void requestPersonKeyCode(apiFetch).then(setSent)} testId="person-key-send-code">{tr('personKey.code.send')}</Button>)}
        </>
      )}
    >
      <div data-testid="person-key-dialog" data-step={step} role="status" className="text-prose leading-6 text-app-text-secondary">
        <p className="m-0">{tr(`personKey.${step}.body`)}</p>
        {step === 'phone' && (
          <>
            <Fingerprint value={fingerprint} label={tr('personKey.fingerprint.onPhone')} testId="person-key-fingerprint" />
            <div className="mt-3 flex items-center gap-2 text-app-text">
              <Spinner size="sm" box={14} tone="current" />
              {tr('personKey.phone.waiting')}
            </div>
          </>
        )}
        {step === 'code' && sent && (
          <TextField className="mt-3" size="lg" value={code} onChange={(v: string) => setCode(v.replace(/\D/g, '').slice(0, 6))} label={tr('personKey.code.label')} placeholder="000000" />
        )}
      </div>
    </Dialog>
  );
}

export function PersonKeyNotice({ takeEarly }: {
  /** What the server said about the key before this code was here, handed over once. */
  takeEarly: ReturnType<typeof keepKeyFrames>['take'];
}) {
  const tr = useT();
  const { info } = useToast();
  const [alarm, setAlarm] = useState<KeyAlarm | null>(null);
  const [need, setNeed] = useState<EnrollNeed>(null);
  // The dialog is open only after a gesture: `null` is closed.
  const [enrolling, setEnrolling] = useState<'working' | 'failed' | null>(null);
  // The fingerprint this device is asked to approve (`person-key:enroll-requested`).
  const [request, setRequest] = useState<string | null>(null);
  // The frame handler outlives a render: it reads the latest of these.
  const say = useRef({ tr, info });
  useEffect(() => { say.current = { tr, info }; });

  // The verdict needs the shell: only the desktop app has a key to judge.
  const check = useCallback((retry = false) => {
    if (isTauri) void checkKeyAtStart(apiFetch, retry).then(setAlarm);
  }, []);

  useEffect(() => {
    check();
    const offNeed = subscribeEnrollNeed(setNeed);
    const onChanged = (f: { from?: string | null; to?: string | null }) => {
      const { tr: t, info: notify } = say.current;
      // A removed key leaves none registered, which is no alarm; a new one may not be ours.
      if (f.to == null) setAlarm(null);
      else {
        check();
        void dropOfferIfRegistered(apiFetch);
      }
      notify(t(f.to == null ? 'personKey.changed.removed' : f.from == null ? 'personKey.changed.registered' : 'personKey.changed.replaced'), CHANGED_MS);
    };
    // Each side approves the other: the phone the key of the Mac, the desktop app a passkey of the phone.
    const onRequest = ({ fingerprint, kind }: { fingerprint?: unknown; kind?: unknown }) => {
      if ((kind === 'passkey') !== isTauri) return;
      if (typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)) setRequest(fingerprint);
    };
    const hear = (frame: unknown) => {
      if ((frame as { type?: unknown }).type === 'person-key:changed') onChanged(frame as { from?: string | null; to?: string | null });
      else onRequest(frame as { fingerprint?: unknown; kind?: unknown });
    };
    const offFrames = subscribeFrames(hear, { types: PERSON_KEY_FRAMES });
    takeEarly().forEach(hear);
    // A window that missed the frame reads it again when it comes back to the front.
    const onFront = () => void dropOfferIfRegistered(apiFetch);
    window.addEventListener('focus', onFront);
    return () => { offNeed(); offFrames(); window.removeEventListener('focus', onFront); };
  }, [check, takeEarly]);

  // Closed and opened again, the outcome of the attempt before says nothing about this one.
  const attempt = useRef(0);
  const enroll = (code?: string) => {
    const mine = ++attempt.current;
    setEnrolling('working');
    void enrollPersonKey(apiFetch, code).then((ok) => {
      if (ok) setAlarm(null);
      // A dialog closed meanwhile stays closed.
      if (mine === attempt.current) setEnrolling((now) => (now === null || ok ? null : 'failed'));
    });
  };
  const close = () => { setEnrolling(null); dismissEnrollNeed(); };

  if (request != null) {
    // The desktop app is only ever asked about a passkey, any other screen only about the key of the Mac.
    const asked = isTauri ? 'personKey.passkey' : 'personKey.approve';
    return (
      <ConfirmDialog
        title={tr(`${asked}.title`)}
        tone="default"
        irreversible
        confirmLabel={tr('personKey.approve.confirm')}
        cancelLabel={tr('personKey.approve.reject')}
        onConfirm={() => {
          setRequest(null);
          void approvePersonKey(apiFetch, request, isTauri ? 'passkey' : undefined).then((ok) => info(tr(ok ? `${asked}.done` : `${asked}.failed`), CHANGED_MS));
        }}
        // Nothing to tell the server: without the approval the app's wait runs out by itself.
        onCancel={() => setRequest(null)}
      >
        {tr(`${asked}.body`)}
        <Fingerprint value={request} label={tr(isTauri ? 'personKey.fingerprint.onPhone' : 'personKey.fingerprint.onMac')} testId="person-key-approve-fingerprint" />
      </ConfirmDialog>
    );
  }

  if (enrolling) {
    const step = need && need.kind !== 'first_key' ? need.kind : enrolling;
    return <EnrollDialog step={step} fingerprint={need?.fingerprint ?? ''} onRetry={() => enroll()} onCode={enroll} onClose={close} />;
  }

  const offer = need?.kind === 'first_key';
  if (!alarm && !offer) return null;
  const text = alarm ? `personKey.alarm.${alarm}` : 'personKey.offer';
  const unreadable = alarm === 'keychain_error';
  return (
    <SystemNotice
      id="key"
      tone={alarm ? 'wait' : 'info'}
      testId="person-key-notice"
      icon={alarm ? <ShieldAlert size={14} aria-hidden="true" /> : <KeyRound size={14} aria-hidden="true" />}
      title={tr(`${text}.title`)}
      onDismiss={() => { setAlarm(null); if (offer) dismissEnrollNeed(); }}
      actions={[{ label: tr(unreadable ? 'personKey.action.retry' : alarm ? 'personKey.action.replace' : 'personKey.action.register'), testId: 'person-key-action', run: () => (unreadable ? check(true) : enroll()) }]}
    >
      <p>{tr(`${text}.body`)}</p>
    </SystemNotice>
  );
}
