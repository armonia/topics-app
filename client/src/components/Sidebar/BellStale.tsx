import { useState } from 'react';
import '../../lib/i18n-bell-words';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { useBellActions } from '../../hooks/useBellPanel';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import type { BellEntry } from '../../lib/bellGroups';
import { bellText } from '../../lib/bellText';
import { Button } from '../../ui/primitives/Button';
import { BellTime } from './BellRows';

/** «Still valid?»: the person ticks, and only their press closes, by the same call «Done» makes. */
export function StaleList({ entries }: { entries: BellEntry[] }) {
  const tr = useT();
  const { isTouch } = useMobile();
  const { closeWaiting } = useBellActions();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const items = entries.flatMap((e) => (e.source === 'waiting' ? [e.item] : []));
  const chosen = items.filter((i) => ticked.has(i.id));
  const toggle = (id: string) => setTicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const close = async () => {
    setBusy(true);
    setFailure(null);
    for (const item of chosen) {
      const reason = await closeWaiting(item.id);
      if (reason !== null) { setFailure(reason); break; }
    }
    setBusy(false);
  };
  return (
    <div data-testid="bell-stale">
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <label className={`flex items-center gap-2.5 cursor-pointer hover:bg-app-hover ${isTouch ? 'min-h-11 px-3.5 text-prose' : 'min-h-8 px-3 text-compact'}`} title={bellText(item.why ?? item.title, tr)} data-testid="bell-stale-row">
              <input type="checkbox" checked={ticked.has(item.id)} onChange={() => toggle(item.id)} aria-label={tr('bell.stale.tick', { title: bellText(item.title, tr) })} />
              <span className="min-w-0 flex-1 truncate text-app-text">{bellText(item.title, tr)}</span>
              {item.since !== null && <BellTime at={item.since} className="text-app-text-muted" />}
            </label>
          </li>
        ))}
      </ul>
      {(chosen.length > 0 || failure) && (
        <div className="sticky bottom-0 flex items-center justify-end gap-2 px-3 py-1.5 bg-app-surface">
          {failure && <span className={`min-w-0 flex-1 truncate text-compact ${DANGER_TEXT}`} role="alert">{failure}</span>}
          <Button variant="primary" size="sm" className={isTouch ? '!h-11 min-w-11' : ''} onClick={!busy && chosen.length > 0 && (() => void close())} testId="bell-stale-close">
            {chosen.length === 1 ? tr('bell.stale.closeOne') : tr('bell.stale.close', { n: chosen.length })}
          </Button>
        </div>
      )}
    </div>
  );
}
