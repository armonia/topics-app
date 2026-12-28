import { useEffect, useState } from 'react';
import { apiFetch } from '../../../lib/shell/net';
import { startVisibleInterval } from '../../../state/documentVisibility';
import type { FreeUsageReport } from '../../../../../shared/free-models';

const POLL_MS = 60_000;

/** Today's usage of the free models, read again every minute the page is seen; null where there is no router. */
export function useFreeUsage(): FreeUsageReport | null {
  const [report, setReport] = useState<FreeUsageReport | null>(null);
  useEffect(() => {
    let alive = true;
    const read = async () => {
      try {
        const res = await apiFetch('/api/providers/endpoints/free-router/usage');
        if (!res.ok) { if (alive) setReport(null); return; }
        const body = await res.json() as { usage?: FreeUsageReport };
        if (alive) setReport(body.usage ?? null);
      } catch { if (alive) setReport(null); }
    };
    void read();
    const stop = startVisibleInterval(() => { void read(); }, POLL_MS);
    return () => { alive = false; stop(); };
  }, []);
  return report;
}
