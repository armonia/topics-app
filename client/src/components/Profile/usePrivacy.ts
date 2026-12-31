/**
 * What a profile publishes, read and written. It saves on the flip; a write
 * that fails puts the switch back and says so.
 */
import { useCallback, useEffect, useState } from 'react';
import { peopleApi, type ProfilePrivacy } from '@/lib/api';

export function usePrivacy(meId: string | null) {
  const [privacy, setPrivacy] = useState<ProfilePrivacy | null>(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!meId) return;
    let canceled = false;
    peopleApi.privacy(meId).then(
      ({ privacy: p }) => { if (!canceled) setPrivacy(p); },
      () => { if (!canceled) setError(true); },
    );
    return () => { canceled = true; };
  }, [meId, round]);

  const reread = useCallback(() => { setError(false); setRound((n) => n + 1); }, []);

  const toggle = useCallback(async (field: keyof ProfilePrivacy) => {
    if (!meId || !privacy || saving) return;
    const before = privacy;
    const after = { ...privacy, [field]: !privacy[field] };
    setPrivacy(after);
    setSaving(true);
    setError(false);
    try {
      const r = await peopleApi.setPrivacy(meId, { [field]: after[field] });
      setPrivacy(r.privacy);
    } catch {
      setPrivacy(before);
      setError(true);
    } finally {
      setSaving(false);
    }
  }, [meId, privacy, saving]);

  return { privacy, error, saving, toggle, reread };
}
