import '../../lib/i18n-settings-parts-words';
import { useT } from '../../hooks/useT';
import { Select } from '../Shared/Select';
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { useQuotaShare } from '../../state/quotaRate';
import { QUOTA_LIMIT_CHOICES, offeredQuotaUnits, type QuotaLimitUnit } from '../../../../shared/usage-shapes';

/** The limit proposed when you set one for a project: 10 percent of an account's week. */
const BUILT_IN_VALUE = 10;
const BUILT_IN_UNIT: QuotaLimitUnit = 'pct';

/** An old money limit is read as the share it holds today; the threshold stays the stored one. */
function stepLabel(unit: QuotaLimitUnit, v: number, quotaOf: (usd: number) => string): string {
  return unit === 'currency' ? quotaOf(v / 100) : `${v}%`;
}

/**
 * QUOTA LIMIT, DEFAULT: the unit and the number a project gets when nobody has
 * set its own from the project menu. Empty settings work: 10 percent of one
 * account's week.
 */
const CAP_BUILT_IN = { pct: { child: 4, chain: 10, parent: 12 }, currency: { child: 15, chain: 40, parent: 50 } } as const;
const CAP_STEPS = { pct: [0, 2, 4, 6, 10, 12, 15, 20, 30, 50], currency: [0, 5, 15, 25, 40, 50, 100, 200] } as const;

/** The sub-agent ceilings: one unit and three numbers, same shape as the project default above. */
function SubagentCapBlock() {
  const t = useT();
  const quotaOf = useQuotaShare();
  const { settings, patch } = useAppSettingsPatch();
  const unit: 'pct' | 'currency' = settings?.subagentCapUnit === 'currency' ? 'currency' : 'pct';
  const rows = [
    { key: 'child', field: 'subagentChildCap' },
    { key: 'chain', field: 'subagentChainCap' },
    { key: 'parent', field: 'subagentParentCap' },
  ] as const;
  const label = (v: number) => (v === 0 ? t('subagentCap.off') : stepLabel(unit, unit === 'currency' ? v * 100 : v, quotaOf));
  return (
    <div className="space-y-4 border-t border-app-border pt-4" data-testid="subagent-cap-section">
      <div className="text-compact font-medium text-app-text">{t('subagentCap.title')}</div>
      <p className="text-compact leading-relaxed text-app-text-muted">{t('subagentCap.blurb')}</p>
      {unit === 'currency' && <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-compact text-app-text">{t('projectQuota.unit')}</span>
        <Select
          ariaLabel={`${t('subagentCap.title')}: ${t('projectQuota.unit')}`}
          align="right"
          value={unit}
          onChange={(u) => { void patch({ subagentCapUnit: u, subagentChildCap: null, subagentChainCap: null, subagentParentCap: null }); }}
          className="max-w-full min-w-35 flex-shrink-0"
          options={offeredQuotaUnits(unit).map((u) => ({ value: u, label: t(`projectQuota.unit.${u}`) }))}
        />
      </div>}
      {rows.map(({ key, field }) => {
        const value = settings?.[field] ?? CAP_BUILT_IN[unit][key];
        const steps: number[] = CAP_STEPS[unit].includes(value as never) ? [...CAP_STEPS[unit]] : [...CAP_STEPS[unit], value].sort((a, b) => a - b);
        return (
          <div key={key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <span className="text-compact text-app-text">{t(`subagentCap.${key}`)}</span>
            <Select
              ariaLabel={t(`subagentCap.${key}`)}
              align="right"
              value={String(value)}
              onChange={(v) => { void patch({ [field]: Number(v) }); }}
              className="max-w-full min-w-35 flex-shrink-0"
              options={steps.map((v) => ({ value: String(v), label: label(v) }))}
            />
          </div>
        );
      })}
    </div>
  );
}

export function QuotaDefaultSection() {
  const t = useT();
  const quotaOf = useQuotaShare();
  const { settings, error, patch } = useAppSettingsPatch();

  const savedUnit = settings?.quotaDefaultUnit === 'points' ? 'pct' : settings?.quotaDefaultUnit; // an old `points` default is the same number as `pct`
  const unit: QuotaLimitUnit = savedUnit === 'currency' ? 'currency' : BUILT_IN_UNIT;
  const steps = QUOTA_LIMIT_CHOICES[unit].filter((v): v is number => v !== null);
  const value = settings?.quotaDefaultLimit ?? BUILT_IN_VALUE;
  const options = (steps.includes(value) ? steps : [...steps, value].sort((a, b) => a - b)).map((v) => ({ value: String(v), label: stepLabel(unit, v, quotaOf) }));

  return (
    <div className="space-y-4" data-testid="quota-default-section">
      <p className="text-compact leading-relaxed text-app-text-muted">{t('quotaDefault.blurb')}</p>
      {unit === 'currency' && <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-compact text-app-text">{t('projectQuota.unit')}</span>
        <Select
          ariaLabel={t('projectQuota.unit')}
          align="right"
          value={unit}
          onChange={(u) => {
            const first = QUOTA_LIMIT_CHOICES[u as QuotaLimitUnit].find((v) => v !== null) ?? BUILT_IN_VALUE;
            void patch({ quotaDefaultUnit: u, quotaDefaultLimit: first });
          }}
          className="max-w-full min-w-35 flex-shrink-0"
          options={offeredQuotaUnits(unit).map((u) => ({ value: u, label: t(`projectQuota.unit.${u}`) }))}
        />
      </div>}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-compact text-app-text">{t('projectQuota.limit')}</span>
        <Select
          ariaLabel={t('projectQuota.limit')}
          align="right"
          value={String(value)}
          onChange={(v) => { void patch({ quotaDefaultLimit: Number(v) }); }}
          className="max-w-full min-w-35 flex-shrink-0"
          options={options}
        />
      </div>
      <SubagentCapBlock />
      {error && <div data-testid="quota-default-error" className="text-compact text-red-600 dark:text-red-400">{t('quotaDefault.saveFailed')}</div>}
    </div>
  );
}
