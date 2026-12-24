import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useId, useState } from 'react';
import { ToggleRow } from './ToggleRow';
import { usePageRows } from '../Shared/rowLook';
import { SettingLine } from '../../ui/settings/SettingList';
import { apiFetch } from '../../lib/shell/net';
import { Button } from '@/ui/primitives/Button';
import { TextField } from '@/ui/primitives/Field';
import { useT } from '@/hooks/useT';

interface Rule { enabled: boolean; proofDays: number; videoDays: number; dedupe: boolean; junkFolders: boolean }
interface Pending { path: string; size: number; reason: string }
interface CleanupState {
  rule: Rule;
  pending?: Pending[];
  pendingCount: number;
  pendingBytes: number;
  lastRun: { count: number; freedBytes: number; at: string } | null;
}

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

/**
 * The standing cleanup of the attachments folder: the switch (off by default),
 * the two ages, what would leave right now, and a manual run. Everything it
 * removes goes to the Trash, which is never emptied for the person.
 */
export function MediaCleanupChoice() {
  const tr = useT();
  const page = usePageRows();
  const [state, setState] = useState<CleanupState | null>(null);
  const pendingId = useId();
  const load = useCallback(() => apiFetch('/api/media-cleanup')
    .then((r) => (r.ok ? (r.json() as Promise<CleanupState>) : null))
    .then((s) => { if (s) setState(s); })
    .catch(() => undefined), []);
  useEffect(() => { void load(); }, [load]);
  const save = (patch: Partial<Rule>) => {
    if (!state) return;
    const rule = { ...state.rule, ...patch };
    setState({ ...state, rule });
    void apiFetch('/api/media-cleanup', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rule) })
      .then(load).catch(() => undefined);
  };
  const run = () => { void apiFetch('/api/media-cleanup', { method: 'POST' }).then(load).catch(() => undefined); };
  if (!state) return null;
  const field = (key: 'proofDays' | 'videoDays', label: string) => (
    <TextField
      type="number" size="sm" ariaLabel={`${label} (${tr('settings.mediaCleanup.days')})`} testId={`media-cleanup-${key}`} className="w-20"
      value={String(state.rule[key])}
      onChange={(v) => { const n = Number(v); if (n >= 1 && n <= 3650) save({ [key]: n }); }}
    />
  );
  const days = (key: 'proofDays' | 'videoDays', label: string) => page ? (
    <SettingLine key={key} label={label} control={<span className="flex items-center gap-2 text-compact text-app-text-secondary">{field(key, label)}{tr('settings.mediaCleanup.days')}</span>} />
  ) : (
    <label key={key} className="flex items-center justify-between gap-2 text-mini text-app-text-secondary">
      {label}
      <span className="flex items-center gap-1.5">{field(key, label)}{tr('settings.mediaCleanup.days')}</span>
    </label>
  );
  const ages = state.rule.enabled && [days('proofDays', tr('settings.mediaCleanup.proofs')), days('videoDays', tr('settings.mediaCleanup.videos'))];
  return (
    <div className={page ? 'divide-y divide-app-border' : 'border-t border-app-border pt-2'} data-testid="media-cleanup">
      <ToggleRow
        setting="mediaCleanup"
        label={tr('settings.mediaCleanup.label')}
        description={tr('settings.mediaCleanup.blurb')}
        value={state.rule.enabled}
        onChange={(v) => save({ enabled: v })}
      />
      {page && ages}
      {state.rule.enabled && <div className={`flex flex-col gap-1 ${page ? 'px-3.5 py-3' : 'mt-1'}`}>
        {!page && ages}
        <p id={pendingId} data-testid="media-cleanup-pending" className="text-mini text-app-text-secondary">
          {tr('settings.mediaCleanup.pending', { n: String(state.pendingCount), size: mb(state.pendingBytes) })}
        </p>
        {(state.pending?.length ?? 0) > 0 && (
          // The list scrolls once it is long, so it takes focus and is named by
          // the count above: a keyboard user can reach and scroll it (axe
          // scrollable-region-focusable).
          <ul
            data-testid="media-cleanup-list"
            tabIndex={0}
            aria-labelledby={pendingId}
            className="max-h-40 overflow-y-auto rounded-sm p-1 text-mini text-app-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60"
          >
            {state.pending!.map((v) => (
              <li key={v.path} className="flex justify-between gap-2" title={v.path}>
                <span className="truncate">{v.path.split('/').slice(-2).join('/')}</span>
                <span className="shrink-0">{tr(`settings.mediaCleanup.reason.${v.reason}`)} · {mb(v.size)}</span>
              </li>
            ))}
          </ul>
        )}
        {state.lastRun && (
          <p className="text-mini text-app-text-secondary">
            {tr('settings.mediaCleanup.last', { n: String(state.lastRun.count), size: mb(state.lastRun.freedBytes) })}
          </p>
        )}
        <div data-testid="media-cleanup-run" className="self-start">
          <Button size="sm" onClick={run}>{tr('settings.mediaCleanup.run')}</Button>
        </div>
      </div>}
    </div>
  );
}
