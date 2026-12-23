/**
 * THE PROJECT'S OWN QUOTA LIMIT (project quota, USAGE-32): a unit and a number,
 * small native selectors in the project's menu, next to (never inside) the
 * external hub's own section (`ProjectHubMenu`) — a project without the hub
 * still gets this one, since it has nothing to do with the hub's brake.
 *
 * `GET`/`POST /api/projects/quota-limit` are Topics' own route, not the
 * hub's `project-settings`: the value shown is read back after a write, same
 * discipline as the hub's own selector, so a refused write never looks saved.
 */
import { useEffect, useState } from 'react';
import { useMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { refreshProjectQuota } from '../../hooks/useProjectQuota';
import { apiFetch } from '../../lib/shell/net';
import { POPOVER_DIVIDER, DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { Segmented } from '../Shared/Segmented';
import { useQuotaShare } from '../../state/quotaRate';
import { QUOTA_LIMIT_CHOICES, offeredQuotaUnits, type QuotaLimitUnit } from '../../../../shared/usage-shapes';

/** How a step of a unit is written: a share, points, or money (stored in cents). */
/** An old money limit is read as the share it holds today; the threshold stays the stored one. */
function stepLabel(unit: QuotaLimitUnit, v: number, quotaOf: (usd: number) => string): string {
  return unit === 'currency' ? quotaOf(v / 100) : `${v}%`;
}

/** A limit set elsewhere (a stretch from the pause question) may sit between the fixed steps: keep it visible and marked, in order. */
function withCurrent(steps: ReadonlyArray<number | null>, current: number | null | undefined): ReadonlyArray<number | null> {
  if (current === null || current === undefined || steps.includes(current)) return steps;
  return [...steps, current].sort((a, b) => (a === null ? -1 : b === null ? 1 : a - b));
}

export function ProjectQuotaMenu({ projectPath }: { projectPath: string }) {
  const tr = useT();
  const quotaOf = useQuotaShare();
  const { isMobile } = useMobile();
  // `undefined` = not known: still reading, or the read failed. Never the default
  // in disguise: a menu that shows 10 while the server said nothing lies.
  const [limit, setLimit] = useState<number | null | undefined>(undefined);
  const [unit, setUnit] = useState<QuotaLimitUnit>('pct');
  // The default of Settings, in force for a project nobody configured (null once a person chose).
  const [proposal, setProposal] = useState<number | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLimit(undefined);
    setReadFailed(false);
    apiFetch(`/api/projects/quota-limit?path=${encodeURIComponent(projectPath)}`)
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then((body: { limit: number | null; value: number | null; unit: QuotaLimitUnit; chosen: boolean }) => {
        if (cancelled) return;
        // Unconfigured: the default is in force (`body.value`), so the menu shows it as the applied value;
        // "none" stays an explicit choice. An agent home gets no default (`value` and `limit` both null).
        setLimit(body.value);
        setProposal(body.chosen ? null : body.value);
        setUnit(body.unit);
      })
      .catch(() => { if (!cancelled) setReadFailed(true); });
    return () => { cancelled = true; };
  }, [projectPath]);

  const write = async (next: number | null, nextUnit: QuotaLimitUnit = unit) => {
    setBusy(true);
    setFailed(null);
    try {
      const r = await apiFetch('/api/projects/quota-limit', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: projectPath, limit: next, unit: nextUnit }),
      });
      const body = (await r.json().catch(() => null)) as { value?: number | null; unit?: QuotaLimitUnit; error?: unknown } | null;
      if (!r.ok) { setFailed(typeof body?.error === 'string' ? body.error : `HTTP ${r.status}`); return; }
      setLimit(body?.value ?? null);
      setProposal(null);
      if (body?.unit) setUnit(body.unit);
      setReadFailed(false);
      refreshProjectQuota();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1 px-3 pb-1.5 pt-1">
      <div className={POPOVER_DIVIDER} />
      <span className="text-mini text-app-text-tertiary">{tr('projectQuota.limit')}</span>
      {offeredQuotaUnits(unit).length > 1 && <Segmented
        value={unit}
        options={offeredQuotaUnits(unit).map((u) => ({ value: u, label: tr(`projectQuota.unit.${u}`) }))}
        onChange={(u) => {
          // A number of the old unit means nothing in the new one: the first step of the new list is "none", so keep the share's default.
          const first = QUOTA_LIMIT_CHOICES[u].find((v) => v !== null) ?? null;
          void write(QUOTA_LIMIT_CHOICES[u].includes(limit ?? null) && limit !== undefined ? limit : first, u);
        }}
        ariaLabel={tr('projectQuota.unit')}
        testId="project-quota-unit"
        disabled={busy}
      />}
      <Segmented
        value={limit === null ? 'none' : String(limit ?? 'none')}
        unset={limit === undefined}
        options={withCurrent(QUOTA_LIMIT_CHOICES[unit], limit).map((v) => (v === null ? { value: 'none', label: tr('projectQuota.limit.none') } : { value: String(v), label: stepLabel(unit, v, quotaOf) }))}
        onChange={(v) => { void write(v === 'none' ? null : Number(v)); }}
        ariaLabel={tr('projectQuota.limit')}
        testId="project-quota-limit"
        perRow={isMobile ? 5 : undefined}
        disabled={busy}
      />
      {proposal !== null && (
        <div data-testid="project-quota-proposal" title={tr('projectQuota.defaultTitle')} className="text-mini text-app-text-tertiary">
          {tr('projectQuota.default')}: {stepLabel(unit, proposal, quotaOf)}
        </div>
      )}
      {readFailed && limit === undefined && (
        <div data-testid="project-quota-unknown" className={`text-mini ${WARNING_TEXT}`}>
          {tr('projectQuota.limit.unknown')}
        </div>
      )}
      {failed && (
        <div data-testid="project-quota-failed" className={`text-mini ${DANGER_TEXT}`}>
          {tr('projectQuota.failed', { why: failed })}
        </div>
      )}
    </div>
  );
}
