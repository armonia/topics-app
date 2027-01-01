/**
 * The per-version changelog, read from the static `/changelog.json` (generated
 * by `bun run changelog`) so the history never rides in the bundle.
 */
import { useCallback, useEffect, useState } from 'react';

interface ChangelogEntry {
  it: string;
  en: string;
  scope: string | null;
  breaking?: boolean;
}

export interface ChangelogVersion {
  version: string;
  date: string;
  sections: { new: ChangelogEntry[]; fixes: ChangelogEntry[]; perf: ChangelogEntry[]; internal: ChangelogEntry[] };
}

/** `versions` is `null` until read; `failed` when the file could not be read. Newest first. */
export function useChangelog() {
  const [versions, setVersions] = useState<ChangelogVersion[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let alive = true;
    fetch('/changelog.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((json: ChangelogVersion[]) => { if (alive) setVersions(json); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [round]);

  const reread = useCallback(() => { setFailed(false); setRound((n) => n + 1); }, []);
  return { versions, failed, reread };
}
