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
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { refreshProjectQuota } from '../../hooks/useProjectQuota';
import { apiFetch } from '../../lib/shell/net';
import { DANGER_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { Segmented } from '../Shared/Segmented';
import { useQuotaShare } from '../../state/quotaRate';
import { QUOTA_LIMIT_CHOICES, offeredQuotaUnits, type QuotaLimitUnit } from '../../../../shared/usage-shapes';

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
  // `undefined` = not known: still reading, or the read failed. Never the default
  // in disguise: a menu that shows 10 while the server said nothing lies.
  const [limit, setLimit] = useState<number | null | undefined>(undefined);
  const [unit, setUnit] = useState<QuotaLimitUnit>('pct');
  // The default of Settings, in force for a project nobody configured (null once a person chose).
  const [proposal, setProposal] = useState<number | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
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

  // One write at a time, the last choice wins. The controls stay live meanwhile:
  // disabled, they lost the focus and the next arrow started over from the top.
  const wanted = useRef<{ limit: number | null; unit: QuotaLimitUnit } | null>(null);
  const writing = useRef(false);
  const write = async (next: number | null, nextUnit: QuotaLimitUnit = unit) => {
    wanted.current = { limit: next, unit: nextUnit };
    if (writing.current) return;
    writing.current = true;
    setFailed(null);
    while (wanted.current) {
      const choice: { limit: number | null; unit: QuotaLimitUnit } = wanted.current;
      wanted.current = null;
      await send(choice);
    }
    writing.current = false;
  };

  const send = async (choice: { limit: number | null; unit: QuotaLimitUnit }) => {
    try {
      const r = await apiFetch('/api/projects/quota-limit', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: projectPath, ...choice }),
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
    }
  };

  return (
    <div className="flex flex-col gap-1 px-3 py-1.5">
      <span className="text-mini text-app-text-tertiary">{tr('projectQuota.limitDay')}</span>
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
      />}
      <Segmented
        value={limit === null ? 'none' : String(limit ?? 'none')}
        unset={limit === undefined}
        options={withCurrent(QUOTA_LIMIT_CHOICES[unit], limit).map((v) => (v === null ? { value: 'none', label: tr('projectQuota.limit.none') } : { value: String(v), label: stepLabel(unit, v, quotaOf) }))}
        onChange={(v) => { void write(v === 'none' ? null : Number(v)); }}
        ariaLabel={tr('projectQuota.limitDay')}
        testId="project-quota-limit"
        // Nine steps on one line of a 320 px menu were «1…», «2…»: two lines, read whole.
        columns={5}
      />
      <span data-testid="project-quota-hint" className="text-mini leading-snug text-app-text-tertiary">{tr('projectQuota.limitDayHint')}</span>
      {/* Always one line tall: read a moment after the menu opens, it would push the rows below down. */}
      <div className="min-h-[1lh] text-mini">
        {proposal !== null && (
          <span data-testid="project-quota-proposal" title={tr('projectQuota.defaultTitle')} className="text-app-text-tertiary">
            {tr('projectQuota.default')}: {stepLabel(unit, proposal, quotaOf)}
          </span>
        )}
        {readFailed && limit === undefined && (
          <span data-testid="project-quota-unknown" className={WARNING_TEXT}>{tr('projectQuota.limit.unknown')}</span>
        )}
      </div>
      {failed && (
        <div data-testid="project-quota-failed" className={`text-mini ${DANGER_TEXT}`}>
          {tr('projectQuota.failed', { why: failed })}
        </div>
      )}
    </div>
  );
}
