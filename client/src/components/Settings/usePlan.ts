/**
 * The plan of this installation: what is granted, how it is bought, and the
 * licence token. One logic for the narrow level of the menus and the page.
 */
import '../../lib/i18n-settings-parts-words';
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useConfirm } from '../../hooks/useConfirm';
import { openExternalOnce } from '../../lib/openExternal';
import { apiFetch } from '../../lib/shell/net';
import {
  chiaveErroreCheckout, chiaveMotivo, POSTI_MIN_ACQUISTO, postiValidi,
  type PaymentState, type PlanState,
} from './pianoState';

export function usePlan() {
  const t = useT();
  const confirm = useConfirm();
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [payment, setPayment] = useState<PaymentState | null>(null);
  const [failed, setFailed] = useState(false);
  const [seats, setSeats] = useState(POSTI_MIN_ACQUISTO);
  const [token, setToken] = useState('');
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    const read = async (path: string) => {
      const r = await apiFetch(path, { credentials: 'same-origin' });
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    };
    try {
      const [l, b] = await Promise.all([read('/api/license'), read('/api/billing')]) as [PlanState, PaymentState];
      setPlan(l);
      setPayment(b);
      setFailed(false);
    } catch {
      // Both routes are local and answer 200 by construction: no answer means
      // the server is down, and no plan is made up.
      setPlan(null);
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    // After the first paint: a synchronous state write on mount is what `set-state-in-effect` flags.
    const first = setTimeout(() => { void load(); }, 0);
    return () => clearTimeout(first);
  }, [load]);

  const reload = useCallback(() => { setFailed(false); return load(); }, [load]);

  const buy = useCallback(async () => {
    setBusy(true);
    setErrorKey(null);
    try {
      const r = await apiFetch('/api/billing/checkout', {
        method: 'POST',
        credentials: 'same-origin',
        // Without the interface mark the server does not read the request as the person's, signed or not.
        headers: { 'Content-Type': 'application/json', 'X-Topics-Action-Origin': 'interface' },
        body: JSON.stringify({ seats: postiValidi(seats) }),
      });
      const b = await r.json().catch(() => null) as { url?: string; code?: string; error?: string } | null;
      if (!r.ok || !b?.url) { setErrorKey(chiaveErroreCheckout(b?.code)); return; }
      openExternalOnce(b.url);
    } catch {
      setErrorKey('plan.checkoutErr.unreachable');
    } finally {
      setBusy(false);
    }
  }, [seats]);

  const install = useCallback(async () => {
    const value = token.trim();
    if (!value) return false;
    setBusy(true);
    setErrorKey(null);
    try {
      const r = await apiFetch('/api/license', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: value }),
      });
      const b = await r.json().catch(() => null) as (PlanState & { error?: string }) | null;
      if (!r.ok || b?.error) {
        // The refusal carries its REASON, which is the useful part: a bare
        // «rejected» reads as a scam to somebody who has just paid.
        setErrorKey(b?.reason ? chiaveMotivo(b.reason) : 'plan.checkoutErr.generic');
        return false;
      }
      setToken('');
      await load();
      return true;
    } catch {
      setErrorKey('plan.checkoutErr.unreachable');
      return false;
    } finally {
      setBusy(false);
    }
  }, [token, load]);

  const remove = useCallback(async () => {
    if (!await confirm({ title: t('plan.remove'), body: t('plan.removeConfirm'), irreversible: true })) return;
    setBusy(true);
    try {
      await apiFetch('/api/license', { method: 'DELETE', credentials: 'same-origin' });
      await load();
    } finally {
      setBusy(false);
    }
  }, [confirm, t, load]);

  const copyId = useCallback(() => {
    if (!plan) return;
    void navigator.clipboard?.writeText(plan.installationId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [plan]);

  return { plan, payment, failed, reload, seats, setSeats, token, setToken, errorKey, busy, copied, buy, install, remove, copyId };
}
