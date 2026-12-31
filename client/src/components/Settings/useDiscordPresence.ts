/** The Discord presence: what the wire says, what others would see, and the one write. */
import '../../lib/i18n-people-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  appSettingsApi,
  profileApi,
  type DiscordActivityPreview,
  type DiscordDetailLevel,
  type DiscordPresenceStatus,
} from '../../lib/api';

export function useDiscordPresence() {
  const t = useT();
  const [status, setStatus] = useState<DiscordPresenceStatus | null>(null);
  const [preview, setPreview] = useState<Record<DiscordDetailLevel, DiscordActivityPreview | null> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const r = await profileApi.discord();
      if (!alive.current) return;
      setStatus(r.status);
      setPreview(r.preview);
      setError(null);
    } catch {
      if (alive.current) setError(t('discord.unreachable'));
    }
  }, [t]);

  useEffect(() => {
    alive.current = true;
    const first = setTimeout(() => { void load(); }, 0);
    // The wire opens and drops with nobody touching anything: without a refresh
    // a surface opened while Discord starts would say «not open» for ever.
    const id = setInterval(() => { void load(); }, 5000);
    return () => { alive.current = false; clearTimeout(first); clearInterval(id); };
  }, [load]);

  /** The same door as every other global knob; the state is read back, the server knows it. */
  const save = useCallback(async (patch: { discordPresenceEnabled?: boolean; discordDetailLevel?: DiscordDetailLevel }) => {
    setBusy(true);
    setError(null);
    // Optimistic on the part just moved, so the round trip does not read as «it did nothing».
    setStatus((s) => (s ? { ...s, ...(patch.discordPresenceEnabled !== undefined ? { enabled: patch.discordPresenceEnabled } : {}), ...(patch.discordDetailLevel ? { level: patch.discordDetailLevel } : {}) } : s));
    try {
      await appSettingsApi.update(patch);
      await load();
    } catch {
      setError(t('discord.saveFailed'));
      await load();
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [load, t]);

  return { status, preview, busy, error, reread: load, save };
}
