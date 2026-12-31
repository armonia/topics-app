/**
 * The state of «Agents and jobs»: the filter, what it lists and the one command
 * on a queued job. The level of the menu and the Settings page both draw it.
 */
import { useCallback, useEffect, useState } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { useSharedNow } from '../../state/useSharedNow';
import { AGENTS_JOBS_FILTER_EVENT, peekAgentsJobsFilter, takeAgentsJobsFilter } from '../../lib/agentsJobsLink';
import { useQuotaShare } from '../../state/quotaRate';
import { useAgentsJobsView } from '../../state/agentsJobsView';
import { setGateWaits } from '../../state/gateWaits';
import { cancelRequest, openingFilter, type JobFilter } from '../../lib/agentsJobs';
import { elapsed, useClock } from './agentsJobsWords';

export function useAgentsJobsList() {
  const tr = useT();
  const quotaOf = useQuotaShare();
  const locale = useLocale();
  const now = useSharedNow();
  const clock = useClock(locale);
  const { view, hub, hubPresent, topics } = useAgentsJobsView();
  // The row of System counts the gates too, from the same read.
  const gates = view.decide - topics.awaitingInput.length;
  useEffect(() => { setGateWaits(gates); }, [gates]);
  // A link (`/lavori/<filter>`) or a door of the app may ask for a filter. Read in
  // render, consumed only once mounted: a render React throws away (a child that
  // suspends on its chunk, seen on WebKit) would otherwise eat the request.
  const [chosen, setChosen] = useState<JobFilter | null>(() => peekAgentsJobsFilter());
  useEffect(() => {
    const asked = () => { const f = takeAgentsJobsFilter(); if (f) setChosen(f); };
    takeAgentsJobsFilter();
    window.addEventListener(AGENTS_JOBS_FILTER_EVENT, asked);
    return () => window.removeEventListener(AGENTS_JOBS_FILTER_EVENT, asked);
  }, []);
  const [timelineOpen, setTimelineOpen] = useState<string | null>(null);
  const filter = chosen ?? openingFilter(view);
  const [withdrawn, setWithdrawn] = useState<Set<string>>(() => new Set());
  const [failedWithdraw, setFailedWithdraw] = useState<string | null>(null);
  const [showAllToday, setShowAllToday] = useState(false);

  const withdraw = useCallback(async (id: string) => {
    const req = cancelRequest(id);
    setFailedWithdraw(null);
    try {
      const r = await apiFetch(req.path, req.init);
      const body = r.ok ? await r.json() as { ok?: boolean } : null;
      if (!body?.ok) throw new Error('not removed');
      setWithdrawn((s) => new Set(s).add(id));
      hub.reread();
    } catch {
      setFailedWithdraw(id);
    }
  }, [hub]);

  const sections = (filter === 'running' ? view.running : filter === 'waiting' ? view.waiting : view.finished)
    .map((s) => ({ ...s, rows: s.rows.filter((r) => !r.cancelId || !withdrawn.has(r.cancelId)) }))
    .filter((s) => s.rows.length > 0);
  const hubDown = hubPresent && hub.state === 'down';
  const downFor = hub.downSince !== null ? elapsed(tr, now - hub.downSince) : '';
  return {
    view, hub, hubPresent, now, clock, quotaOf, filter, setChosen, sections, hubDown, downFor,
    withdraw, failedWithdraw, showAllToday, setShowAllToday, timelineOpen, setTimelineOpen,
  };
}
