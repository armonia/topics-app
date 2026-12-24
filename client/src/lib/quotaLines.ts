/**
 * THE QUOTAS OF A PROVIDER, one line per account, from whichever source this
 * installation has: the accounts of the proxy and the hub's meters where they
 * exist, else the plan's own two windows, which the server reads for everybody.
 */
import type { ClaudeAccount, MeteredProvider } from './accountQuotas';
import type { PlanUsage } from '../../../shared/provider-hold';

export interface QuotaLine {
  id: string;
  /** The account's name; null when the provider has only one and it needs none. */
  name: string | null;
  inUse: boolean;
  tone: 'ok' | 'warn' | 'bad' | 'quiet';
  fiveH: { pct: number | null; resetsAtMs: number | null };
  week: { pct: number | null; resetsAtMs: number | null };
}

const NONE = { pct: null, resetsAtMs: null };

const TONE: Record<ClaudeAccount['state'], QuotaLine['tone']> = { 'in-use': 'ok', ready: 'quiet', off: 'quiet', capped: 'warn', limited: 'warn', expired: 'bad' };

export function quotaLines(provider: string, sources: {
  accounts: readonly ClaudeAccount[];
  metered: readonly MeteredProvider[];
  plan: PlanUsage | null;
}): QuotaLine[] {
  if (provider === 'claude-code') {
    if (sources.accounts.length > 0) {
      return sources.accounts.map((a) => ({
        id: a.name, name: a.label, inUse: a.active, tone: TONE[a.state], fiveH: a.fiveH ?? NONE, week: a.week ?? NONE,
      }));
    }
    const { fiveHour, sevenDay } = sources.plan ?? { fiveHour: null, sevenDay: null };
    if (!fiveHour && !sevenDay) return [];
    return [{
      id: 'plan', name: null, inUse: true, tone: 'ok',
      fiveH: fiveHour ? { pct: fiveHour.utilization, resetsAtMs: fiveHour.resetsAtMs } : NONE,
      week: sevenDay ? { pct: sevenDay.utilization, resetsAtMs: sevenDay.resetsAtMs } : NONE,
    }];
  }
  const mine = sources.metered.filter((m) => m.provider === provider);
  return mine.map((m) => ({
    id: `${m.provider}:${m.account}`, name: mine.length > 1 ? m.account : null, inUse: true,
    tone: m.loginDead ? 'bad' : m.braked ? 'warn' : 'ok',
    fiveH: { pct: m.fiveH, resetsAtMs: null }, week: { pct: m.week, resetsAtMs: m.weekResetsAtMs },
  }));
}
