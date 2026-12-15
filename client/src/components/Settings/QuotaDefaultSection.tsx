import { useT } from '../../hooks/useT';
import { Select } from '../Shared/Select';
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { QUOTA_LIMIT_CHOICES, QUOTA_LIMIT_UNITS, type QuotaLimitUnit } from '../../../../shared/usage-shapes';

/** The limit proposed when you set one for a project: 10 percent of an account's week. */
const BUILT_IN_VALUE = 10;
const BUILT_IN_UNIT: QuotaLimitUnit = 'pct';

function stepLabel(unit: QuotaLimitUnit, v: number): string {
  if (unit === 'pct') return `${v}%`;
  return unit === 'currency' ? String(v / 100) : String(v);
}

/**
 * QUOTA LIMIT, DEFAULT: the unit and the number a project gets when nobody has
 * set its own from the project menu. Empty settings work: 10 percent of one
 * account's week.
 */
export function QuotaDefaultSection() {
  const t = useT();
  const { settings, error, patch } = useAppSettingsPatch();

  const savedUnit = settings?.quotaDefaultUnit === 'points' ? 'pct' : settings?.quotaDefaultUnit; // an old `points` default is the same number as `pct`
  const unit = (QUOTA_LIMIT_UNITS as readonly string[]).includes(savedUnit ?? '') ? (savedUnit as QuotaLimitUnit) : BUILT_IN_UNIT;
  const steps = QUOTA_LIMIT_CHOICES[unit].filter((v): v is number => v !== null);
  const value = settings?.quotaDefaultLimit ?? BUILT_IN_VALUE;
  const options = (steps.includes(value) ? steps : [...steps, value].sort((a, b) => a - b)).map((v) => ({ value: String(v), label: stepLabel(unit, v) }));

  return (
    <div className="space-y-4" data-testid="quota-default-section">
      <p className="text-compact leading-relaxed text-app-text-muted">{t('quotaDefault.blurb')}</p>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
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
          options={QUOTA_LIMIT_UNITS.map((u) => ({ value: u, label: t(`projectQuota.unit.${u}`) }))}
        />
      </div>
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
      {error && <div data-testid="quota-default-error" className="text-compact text-red-600 dark:text-red-400">{t('quotaDefault.saveFailed')}</div>}
    </div>
  );
}
