/**
 * The public page of this installation: its token, the address that reaches it,
 * and the two deliberate gestures (publish, revoke).
 */
import '../../lib/i18n-people-words';
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { appSettingsApi, type AppBehaviorSettings } from '../../lib/api';
import { publicProfileUrl, type RelayEndpoint } from '../../lib/publicProfileUrl';
import { serverHttpBase, apiFetch } from '../../lib/shell/net';

/** What the server said about a failed publish or revoke, or `null` when it said nothing. */
function failureText(e: unknown): string | null {
  const message = e instanceof Error ? e.message.trim() : '';
  return message || null;
}

export function usePublicPage() {
  const t = useT();
  const [appSettings, setAppSettings] = useState<AppBehaviorSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [relay, setRelay] = useState<RelayEndpoint | null>(null);
  const [busy, setBusy] = useState<'publishing' | 'revoking' | null>(null);
  /** Why the last gesture did not go through: a silent failed revoke would leave
   *  somebody believing a public URL is closed while it still answers. */
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let alive = true;
    appSettingsApi.get()
      .then((s) => { if (alive) setAppSettings(s); })
      .catch(() => { if (alive) setFailed(true); });
    // The relay is the only address that leaves this machine: whether there is
    // one decides how far the link travels.
    apiFetch('/api/auth/relay', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((r: RelayEndpoint) => { if (alive) setRelay(r); })
      .catch(() => { if (alive) setRelay({ enabled: false, baseUrl: null, relayId: null }); });
    return () => { alive = false; };
  }, [round]);

  const reread = useCallback(() => { setFailed(false); setRound((n) => n + 1); }, []);

  const token = appSettings?.profileShareToken ?? null;
  // The origin is NOT `window.location.origin` alone: under the desktop shell
  // that is `tauri://localhost`, which is not an address.
  const link = publicProfileUrl(
    typeof window !== 'undefined' ? window.location.origin : '',
    serverHttpBase(),
    relay,
    token,
  );

  const publish = useCallback(async () => {
    if (busy) return;
    setBusy('publishing');
    setError(null);
    try {
      const published = await appSettingsApi.publishProfile();
      setAppSettings((s) => s ? { ...s, profileShareToken: published } : s);
    } catch (e) {
      setError(failureText(e) ?? t('profile.public.failed'));
    } finally {
      setBusy(null);
    }
  }, [t, busy]);

  const revoke = useCallback(async () => {
    if (busy) return;
    setBusy('revoking');
    setError(null);
    try {
      await appSettingsApi.revokeProfile();
      // Only AFTER the server confirmed it: a link shown as closed on a failed
      // request is the one lie this surface must never tell.
      setAppSettings((s) => s ? { ...s, profileShareToken: null } : s);
    } catch (e) {
      setError(failureText(e) ?? t('profile.public.failed'));
    } finally {
      setBusy(null);
    }
  }, [t, busy]);

  return { known: appSettings !== null, failed, reread, token, url: link.url, reach: link.reach, busy, error, publish, revoke };
}
