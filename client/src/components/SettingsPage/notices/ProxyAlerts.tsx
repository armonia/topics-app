import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { useT } from '../../../hooks/useT';
import { apiFetch } from '../../../lib/shell/net';
import { useHubEverRead } from '../../../state/hubLive';
import { SwitchRow } from '../../Sidebar/PreferenceRow';

/** The proxy's notifications setting, or null when the proxy does not answer with its settings. */
async function readProxyAlerts(): Promise<boolean | null> {
  try {
    const r = await apiFetch('/api/switchboard/settings');
    const body = r.ok ? await r.json() as { proxyEnabled?: unknown; notifications?: unknown } : null;
    return body && typeof body.proxyEnabled === 'boolean' ? body.notifications !== false : null;
  } catch {
    return null;
  }
}

/**
 * THE ACCOUNTS PROXY'S OWN ALERTS (hub-smistamento): the Mac notifications the
 * Claude proxy sends on an account switch, a limit or an error. They are a
 * setting of the proxy, not of Topics: the switch writes it there and shows
 * what it reads back. Only where the hub is, and only once the proxy answered.
 */
export function ProxyAlerts() {
  const tr = useT();
  const present = useHubEverRead();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!present) return;
    let alive = true;
    void readProxyAlerts().then((v) => { if (alive) setOn(v); });
    return () => { alive = false; };
  }, [present]);
  if (!present || on === null) return null;
  const change = async (v: boolean) => {
    setBusy(true);
    try {
      await apiFetch('/api/switchboard/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ notifications: v }) });
    } catch { /* the read below says what is true */ }
    setOn(await readProxyAlerts());
    setBusy(false);
  };
  return <SwitchRow label={tr('accounts.notif')} hint={tr('accounts.notifHint')} checked={on} disabled={busy} onChange={(v) => void change(v)} testId="notif-proxy-alerts" />;
}
