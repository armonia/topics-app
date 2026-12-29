/**
 * THE ACCOUNTS, READ AND COMMANDED: the proxy's accounts and rules, the hub's
 * pace and brake, and the one writer of both. Shared by the accounts tab and by
 * the Agents page of Settings. `present` is false where the hub was never read:
 * most installations have none, and then there is nothing here to show.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useT } from '../../hooks/useT';
import { useHubEverRead, useHubLive, refreshHubLive } from '../../state/hubLive';
import { startVisibleInterval } from '../../state/documentVisibility';
import { apiFetch } from '../../lib/shell/net';
import { HOT_QUOTA_AT } from '../Sidebar/hotQuota';
import { backgroundHold, commandRequest, hotDecision, meteredProviders, readProxyAccounts, readProxySettings } from '../../lib/accountQuotas';
import { orphanBoardAccounts, readAccountTrails, readArchivedAccounts, readBoardAccounts, readProxyHealth, type ArchivedAccount } from '../../lib/accountInsights';
import type { Run } from './accountCardParts';
import { useClock } from './useAccountClock';
import { readJson } from '../../lib/readJson';
import { readResets, type AccountResets } from '../../lib/accountResets';
import type { ResetsRead } from './ResetCredits';

/** The proxy recomputes its windows on every request; a read every 15 s is plenty for a view. */
const POLL_MS = 15_000;

interface ProxyReads {
  profiles: unknown;
  settings: unknown;
  /** The hub's board: per account the pace dial, the forecast, the extra windows, the login, who spent. */
  board: unknown;
  at: number;
}

type Fetched = { profiles: unknown; settings: unknown; board: unknown };

async function fetchProxy(): Promise<Fetched> {
  const [profiles, settings, board] = await Promise.all([readJson('/api/switchboard/profiles'), readJson('/api/switchboard/settings'), readJson('/api/hub/board')]);
  return { profiles, settings, board };
}

/** The proxy's accounts and rules, again every POLL_MS while visible and after every write. */
function useProxyReads(enabled: boolean): { reads: ProxyReads | null; failing: boolean; reread: () => Promise<void> } {
  const [reads, setReads] = useState<ProxyReads | null>(null);
  const [failing, setFailing] = useState(false);
  const alive = useRef(true);
  const apply = useCallback(({ profiles, settings, board }: Fetched) => {
    if (!alive.current) return;
    const hasProxy = Boolean(profiles || settings);
    setFailing(!hasProxy);
    // A failed read keeps the last good one: the band says how old it is.
    if (hasProxy || board) setReads((prev) => ({ profiles: profiles ?? prev?.profiles, settings: settings ?? prev?.settings, board: board ?? prev?.board, at: hasProxy ? Date.now() : prev?.at ?? Date.now() }));
  }, []);
  const reread = useCallback(() => fetchProxy().then(apply), [apply]);
  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    void fetchProxy().then(apply);
    // The hub's state is read again too: a window whose socket is reconnecting
    // (seen on WebKit) never gets the hub-down frame, the server's snapshot has it.
    const stop = startVisibleInterval(() => { void fetchProxy().then(apply); void refreshHubLive(); }, POLL_MS);
    return () => { alive.current = false; stop(); };
  }, [enabled, apply]);
  return { reads, failing, reread };
}

/** The resets per account, read like the rest; a read that fails keeps the last list. */
function useAccountResets(enabled: boolean): ResetsRead {
  const [last, setLast] = useState<{ list: AccountResets[]; at: number }>({ list: [], at: 0 });
  const reread = useCallback(() => readJson('/api/account-resets').then((raw) => { const list = readResets(raw); if (list) setLast({ list, at: Date.now() }); }), []);
  useEffect(() => {
    if (!enabled) return undefined;
    void reread();
    return startVisibleInterval(() => void reread(), POLL_MS);
  }, [enabled, reread]);
  return { ...last, reread };
}

/**
 * The hub's pace and brake, kept at their last good reading: the live reader
 * drops the numbers when the hub stops answering, and this view keeps them
 * under the band that says how old they are.
 */
function useKeptHub(): { pace: unknown; gates: unknown; answering: boolean; seenAt: number | null } {
  const live = useHubLive();
  const pace = live.pace?.data;
  const gates = live.gates?.data;
  const answering = pace !== undefined || gates !== undefined;
  const at = Math.max(live.pace?.at ?? 0, live.gates?.at ?? 0);
  const [kept, setKept] = useState<{ pace: unknown; gates: unknown; at: number }>({ pace: undefined, gates: undefined, at: 0 });
  // Adjusted while rendering, the way React keeps state derived from a prop.
  if ((pace !== undefined && pace !== kept.pace) || (gates !== undefined && gates !== kept.gates)) {
    setKept({ pace: pace ?? kept.pace, gates: gates ?? kept.gates, at });
  }
  // An unchanged reading is not pushed again: while the hub answers, now is a time it was true.
  const [okAt, setOkAt] = useState(0);
  useEffect(() => (answering ? startVisibleInterval(() => setOkAt(Date.now()), POLL_MS) : undefined), [answering]);
  const seenAt = Math.max(kept.at, answering ? at : 0, okAt);
  return { pace: pace ?? kept.pace, gates: gates ?? kept.gates, answering, seenAt: seenAt > 0 ? seenAt : null };
}

export function useAccountQuotas() {
  const tr = useT();
  const locale = useLocale();
  const clock = useClock(locale);
  const present = useHubEverRead();
  const hub = useKeptHub();
  const { reads, failing, reread } = useProxyReads(present);
  const [failure, setFailure] = useState<string | null>(null);
  const resets = useAccountResets(present);

  const proxy = useMemo(() => readProxyAccounts(reads?.profiles), [reads]);
  const settings = useMemo(() => readProxySettings(reads?.settings), [reads]);
  const metered = useMemo(() => meteredProviders(hub.pace, hub.gates), [hub.pace, hub.gates]);
  const trails = useMemo(() => readAccountTrails(reads?.profiles), [reads?.profiles]);
  const health = useMemo(() => readProxyHealth(reads?.profiles), [reads?.profiles]);
  const board = useMemo(() => readBoardAccounts(reads?.board), [reads?.board]);
  // The hub's bridge keeps its board for up to two minutes: after an archive or a
  // restore the list the write answered with stands until a newer board arrives.
  const [archivedAnswer, setArchivedAnswer] = useState<{ at: number; list: ArchivedAccount[] } | null>(null);
  const boardAt = typeof (reads?.board as { at?: unknown } | undefined)?.at === 'number' ? (reads!.board as { at: number }).at : 0;
  const archived = useMemo(
    () => (archivedAnswer && archivedAnswer.at > boardAt ? archivedAnswer.list : readArchivedAccounts(reads?.board)),
    [archivedAnswer, boardAt, reads?.board],
  );
  const expiring = board.filter((b) => b.api?.expiring);
  // An account the board names and no card shows: its login died, so it has no quota anywhere else.
  const orphans = orphanBoardAccounts(board, [
    ...(proxy?.accounts ?? []).map((a) => ({ provider: 'claude', names: [a.label, a.name] })),
    ...metered.map((m) => ({ provider: m.provider, names: [m.account] })),
  ]);
  const hold = backgroundHold(hub.gates);
  const decision = proxy ? hotDecision(proxy.accounts, HOT_QUOTA_AT) : null;

  // Every write goes to its service and the view then reads back what is true.
  const run = useCallback<Run>(async (c) => {
    const req = commandRequest(c);
    setFailure(null);
    try {
      const r = await apiFetch(req.path, {
        method: req.method,
        headers: req.body ? { 'content-type': 'application/json' } : undefined,
        body: req.body ? JSON.stringify(req.body) : undefined,
      });
      if (!r.ok) {
        const why = await r.json().then((b: { error?: unknown }) => String(b.error ?? r.status)).catch(() => String(r.status));
        setFailure(tr('accounts.failed', { why }));
        return false;
      }
      if (c.kind === 'archive' || c.kind === 'restore') {
        const answer: unknown = await r.json().catch(() => null);
        setArchivedAnswer({ at: Date.now(), list: readArchivedAccounts(answer) });
      }
      return true;
    } catch (e) {
      setFailure(tr('accounts.failed', { why: e instanceof Error ? e.message : String(e) }));
      return false;
    } finally {
      await Promise.all([reread(), req.path.startsWith('/api/hub/') ? refreshHubLive() : Promise.resolve()]);
    }
  }, [reread, tr]);

  return { resets, present, clock, hub, reads, failing, reread, failure, proxy, settings, metered, trails, health, board, archived, expiring, orphans, hold, decision, run };
}
