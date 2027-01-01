/** HOW MUCH A PROJECT CAN USE: the proposed limit is dragged over what each project used, and given to who has none. */
import { useState } from 'react';
import { useAppSettingsPatch } from '../../../hooks/useAppSettingsPatch';
import { refreshProjectQuota, useProjectQuota } from '../../../hooks/useProjectQuota';
import { useT } from '../../../hooks/useT';
import { apiFetch } from '../../../lib/shell/net';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { useProjectNames } from '../../../lib/projectLabel';
import { quotaProjectName } from '../../../lib/projectQuotaMeter';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { ThresholdBar } from '../../../ui/settings/ThresholdBar';
import { QUOTA_LIMIT_CHOICES, type ProjectQuotaRow } from '../../../../../shared/usage-shapes';
import { Segmented } from '../../Shared/Segmented';
import { Select } from '../../Shared/Select';
import { SettingSpot } from '../SettingSpot';
import { DEFAULT_PROJECT_LIMIT_PCT } from '../../../../../shared/setting-defaults';

/** Shares this small would be empty bars: they are counted, not drawn. */
const SHOWN_FROM = 0.1;

/** The limit in percent of the week. One written in money has no place on this scale: the menu says there is one. */
const pctLimit = (row: ProjectQuotaRow): number | null => (row.limitUnit === 'currency' ? null : row.limit);

export function ProjectLimits() {
  const tr = useT();
  useProjectNames();
  const { quota } = useProjectQuota();
  const { settings, error, settle } = useAppSettingsPatch();
  const [week, setWeek] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const proposed = settings?.quotaDefaultUnit === 'currency' ? DEFAULT_PROJECT_LIMIT_PCT : settings?.quotaDefaultLimit ?? DEFAULT_PROJECT_LIMIT_PCT;
  const used = (r: ProjectQuotaRow) => (week ? r.points7d : r.measured24h !== null && r.limitUnit !== 'currency' ? r.measured24h : r.points24h);
  const all = [...(quota?.projects ?? [])].sort((a, b) => (used(b) ?? 0) - (used(a) ?? 0));
  const rows = all.filter((r) => (used(r) ?? 0) >= SHOWN_FROM || r.limitValue !== null);
  const own = rows.filter((r) => r.projectId !== null);
  const without = own.filter((r) => r.limitValue === null);
  const stopped = own.filter((r) => r.limit !== null && r.measured24h !== null && r.measured24h >= r.limit);
  const max = Math.max(20, Math.ceil(Math.max(proposed, ...rows.map((r) => Math.max(used(r) ?? 0, pctLimit(r) ?? 0))) / 10) * 10);

  const write = async (targets: ProjectQuotaRow[], limit: number | null) => {
    setBusy(true);
    setFailed(null);
    try {
      for (const row of targets) {
        const r = await apiFetch('/api/projects/quota-limit', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: row.projectPath, limit, unit: 'pct' }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
      }
    } catch (e) {
      setFailed(tr('projectQuota.failed', { why: e instanceof Error ? e.message : String(e) }));
    } finally {
      refreshProjectQuota();
      setBusy(false);
    }
  };
  const propose = (n: number) => settle({ quotaDefaultLimit: n, quotaDefaultUnit: 'pct' });

  const say = (n: number | null) => (n === null ? '-' : `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)}%`);
  const limitOptions = (row: ProjectQuotaRow) => {
    const current = row.limitUnit === 'currency' ? null : row.limitValue;
    const steps = QUOTA_LIMIT_CHOICES.pct.filter((v): v is number => v !== null);
    const known = current === null || steps.includes(current) ? steps : [...steps, current].sort((a, b) => a - b);
    return [{ value: 'none', label: tr('settingsPage.agents.limit.none') }, ...known.map((v) => ({ value: String(v), label: tr('settingsPage.agents.limit.value', { n: v }) }))];
  };

  return (
    <SettingSpot id="projectLimit">
      <SettingGroup
        title={tr('settingsPage.item.projectLimit')} description={tr(week ? 'settingsPage.agents.limit.hint7d' : 'settingsPage.agents.limit.hint')}
        actions={(
          <Segmented<'24h' | '7d'>
            value={week ? '7d' : '24h'} onChange={(v) => setWeek(v === '7d')} ariaLabel={tr('settingsPage.agents.limit.window')} testId="settings-limit-window"
            options={[{ value: '24h', label: tr('settingsPage.agents.limit.24h') }, { value: '7d', label: tr('settingsPage.agents.limit.7d') }]}
          />
        )}
      >
        {/* Not before the saved value is here: a press made on the placeholder would be lost. */}
        {settings && <ThresholdBar
          value={proposed} min={1} max={max} onChange={propose} label={tr('settingsPage.agents.limit.aria')} flag={tr('settingsPage.agents.limit.proposed', { n: proposed })}
          rows={rows.map((r) => {
            const name = quotaProjectName(r) ?? tr('settingsPage.agents.limit.outside');
            return {
              id: r.projectId ?? 'outside', label: name, value: used(r), say: say(used(r)), mark: week ? null : pctLimit(r), over: stopped.includes(r),
              trailing: r.projectId === null ? null : (
                <Select
                  value={r.limitValue === null || r.limitUnit === 'currency' ? 'none' : String(r.limitValue)} options={limitOptions(r)} disabled={busy} align="right"
                  ariaLabel={tr('settingsPage.agents.limit.of', { name })} testId="settings-project-limit" className="w-full"
                  onChange={(v) => { void write([r], v === 'none' ? null : Number(v)); }}
                />
              ),
            };
          })}
        />}
        <div className="flex min-h-13 flex-wrap items-center gap-x-4 gap-y-2 px-3.5 py-2" data-testid="settings-limit-summary">
          <div className="min-w-50 flex-1">
            <div className="text-prose text-app-text">
              {rows.length === 0 ? tr('settingsPage.agents.limit.empty')
                : stopped.length === 0 ? tr('settingsPage.agents.limit.free')
                  : stopped.length === 1 ? tr('settingsPage.agents.limit.stoppedOne', { name: quotaProjectName(stopped[0]) ?? '' })
                    : tr('settingsPage.agents.limit.stopped', { n: stopped.length })}
            </div>
            {own.length > 0 && (
              <div className="text-compact text-app-text-secondary">
                {without.length === 0 ? tr('settingsPage.agents.limit.allSet')
                  : without.length === 1 ? tr('settingsPage.agents.limit.withoutOne', { name: quotaProjectName(without[0]) ?? '' })
                    : tr('settingsPage.agents.limit.without', { n: without.length })}
              </div>
            )}
            {(failed || error) && <div role="alert" className={`text-compact ${DANGER_TEXT}`}>{failed ?? tr('settingsPage.saveFailed')}</div>}
          </div>
          {without.length > 0 && (
            <Button size="sm" className="coarse:h-11" onClick={busy ? false : () => { void write(without, proposed); }}>
              {without.length === 1 ? tr('settingsPage.agents.limit.giveOne', { n: proposed }) : tr('settingsPage.agents.limit.give', { n: proposed, m: without.length })}
            </Button>
          )}
        </div>
      </SettingGroup>
    </SettingSpot>
  );
}
