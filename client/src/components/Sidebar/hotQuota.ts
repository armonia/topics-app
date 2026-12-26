/**
 * THE HOTTEST QUOTA, in the tail of the row that opens «Account e quote»
 * (hub-smistamento, HUBBR-10). It rode on the user card and on the phone's
 * profile door too until 23/12: a full quota is said by the bell and the tray,
 * and one fact has one place. Pure: the hub's `pace` in, the words out.
 */
import type { Translate } from '../../../../shared/queue-reason-text';

/** From here a quota is worth a signal: under it the row says nothing. */
export const HOT_QUOTA_AT = 80;

const PLAN_PROVIDER_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', muse: 'Muse' };

/**
 * The plan in use whose week or five hours is highest, only from
 * `HOT_QUOTA_AT`. An account that is not in use is left out: two spent
 * accounts waiting for their reset would keep the row at 100% all week and
 * teach nobody anything. Null without the hub or below the threshold.
 */
export function highestQuota(pace: unknown, tr: Translate): { text: string; title: string; pct: number } | null {
  if (!Array.isArray(pace)) return null;
  let best: { pct: number; week: boolean; who: string; provider: string } | null = null;
  const others: { who: string; pct: number }[] = [];
  for (const r of pace) {
    if (typeof r !== 'object' || r === null) continue;
    const row = r as { provider?: unknown; account?: unknown; active?: unknown; used?: unknown; fiveHour?: { used?: unknown } | null };
    if (row.active !== true) continue;
    const provider = PLAN_PROVIDER_NAME[String(row.provider)] ?? String(row.provider);
    const who = `${provider} ${typeof row.account === 'string' ? row.account : ''}`.trim();
    const week = typeof row.used === 'number' ? row.used : -1;
    const five = typeof row.fiveHour?.used === 'number' ? row.fiveHour.used : -1;
    const pick = week >= five ? { pct: week, week: true } : { pct: five, week: false };
    if (pick.pct >= 0) others.push({ who, pct: Math.round(pick.pct) });
    if (!best || pick.pct > best.pct) best = { ...pick, who, provider };
  }
  if (!best || best.pct < HOT_QUOTA_AT) return null;
  const pct = Math.round(best.pct);
  // The visible text NAMES the provider and the figure; the window goes in the title: a bare «week 100%» read as the state of
  // the account in use when it was another provider's. The title also carries
  // the other active rows, so the state of the provider in use stays readable
  // when a secondary one is the most used.
  const peak = best;
  const rest = others.filter((o) => o.who !== peak.who).map((o) => `${o.who} ${o.pct}%`);
  const title = tr('accounts.hot.title', { who: best.who, window: tr(best.week ? 'accounts.window.week' : 'accounts.window.fiveH'), pct });
  return {
    pct,
    text: tr('accounts.hot.named', { provider: best.provider, pct }),
    title: rest.length ? `${title}. ${tr('accounts.hot.others', { list: rest.join(', ') })}` : title,
  };
}
