/** The page's own responsiveness, as sentences: the menu's lines and the Settings rows say the same. */
import '../../lib/i18n-perf-words';
import { useEffect, useMemo } from 'react';
import { useT } from '@/hooks/useT';
import { refreshTotal, useInteractionTiming } from '@/lib/eventTiming';
import { measureStorageUsage, useStorageDiscards } from '@/lib/storageLedger';
import { SLOW_INTERACTION_MS } from '../../../../shared/interaction-histogram';

/** Past this an interaction is read as a delay, the same ceiling `check:inp-shell` holds the product to. */
const GOOD_MS = 200;

function worstColor(ms: number): string {
  if (ms > GOOD_MS) return 'text-red-500';
  if (ms > 100) return 'text-amber-500';
  return 'text-app-text';
}

export function useInteractionFacts() {
  const tr = useT();
  const timing = useInteractionTiming();
  const discards = useStorageDiscards();
  // The fast interactions only move the total when asked: a panel that just
  // opened divides by a fresh one.
  useEffect(() => { refreshTotal(); }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- discards is a re-run trigger: the usage is re-measured when storage is discarded
  const usage = useMemo(() => measureStorageUsage(), [discards]);
  const mb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);

  const worst = timing.worst;
  const p95 = timing.p95Ms;
  return {
    worst: {
      text: !timing.supported ? tr('perf.interaction.unsupported')
        : worst ? tr('perf.interaction.worst', { ms: worst.durationMs, target: worst.target })
        : tr('perf.interaction.none', { ms: SLOW_INTERACTION_MS }),
      color: worst ? worstColor(worst.durationMs) : 'text-app-text-muted',
      target: worst?.target,
    },
    p95: !timing.supported || timing.total <= 0 ? null
      : p95 !== null && p95 > SLOW_INTERACTION_MS
        ? tr('perf.interaction.p95', { p95, total: timing.total, slow: timing.slow })
        : tr('perf.interaction.p95Under', { ms: SLOW_INTERACTION_MS, total: timing.total }),
    storage: {
      text: [
        tr('perf.storage.usage', { used: mb(usage.usedBytes), limit: mb(usage.limitBytes) }),
        discards.total > 0 ? tr('perf.storage.refused', { n: discards.total }) : null,
        discards.userData > 0 ? tr('perf.storage.userData', { n: discards.userData }) : null,
      ].filter(Boolean).join(' · '),
      color: discards.userData > 0 ? 'text-red-500' : discards.total > 0 ? 'text-amber-500' : 'text-app-text-muted',
      title: discards.keys.map((row) => `${row.key}: ${row.quota + row.denied}`).join('\n'),
    },
  };
}
