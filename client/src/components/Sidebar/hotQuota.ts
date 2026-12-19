/**
 * THE HOTTEST QUOTA, on the card with your name and in the tail of the row
 * that opens «Account e quote» (hub-smistamento, HUBBR-10).
 *
 * A module of its own because the card is in the first paint of every window:
 * next to the form tails it would pull their imports into the entry chunk.
 * Pure: the hub's `pace` in, the words out.
 */
import type { Translate } from '../../../../shared/queue-reason-text';

/** From here a quota is worth a signal on the user card: under it the card says nothing. */
export const HOT_QUOTA_AT = 80;

const PLAN_PROVIDER_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', muse: 'Muse' };

/**
 * THE HOTTEST QUOTA, on the card with your name (hub-smistamento): the plan in
 * use whose week or five hours is highest, only from `HOT_QUOTA_AT`. An account
 * that is not in use is left out: two spent accounts waiting for their reset
 * would keep the card at 100% all week and teach nobody anything. Read from the
 * hub's `pace`; null without the hub or below the threshold.
 */
export function highestQuota(pace: unknown, tr: Translate): { text: string; title: string; pct: number } | null {
  const hot = mostUsed(pace, tr);
  return hot ? { pct: hot.pct, text: hot.text, title: hot.title } : null;
}

/** The most used quota with its title in two forms: `lead` alone, and `title` with the other plans in use. */
function mostUsed(pace: unknown, tr: Translate): { text: string; title: string; lead: string; pct: number } | null {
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
    lead: title,
    text: tr('accounts.hot.named', { provider: best.provider, pct }),
    title: rest.length ? `${title}. ${tr('accounts.hot.others', { list: rest.join(', ') })}` : title,
  };
}

/**
 * THE PROFILE DOOR OF THE PHONE'S BOTTOM ROW, with the same most used quota the
 * desktop card carries. The slot is a fifth of a phone wide: the chip holds the
 * figure alone («86%»), and the window and the account move to the door's
 * name and tooltip, which is also what a screen reader hears: the figure is
 * only drawn, so the name has to say it.
 */
export function profileDoor(nome: string | null, pace: unknown, tr: Translate): { title: string; chip: string | null } {
  const base = nome ? tr('sidebar.profileDoorTitleNamed', { nome }) : tr('sidebar.profileDoorTitle');
  // The door's name keeps the most used plan alone: the phone's menu row and the
  // card's tooltip carry the other plans in use.
  const hot = mostUsed(pace, tr);
  if (!hot) return { title: base, chip: null };
  return { title: `${base}. ${hot.lead}`, chip: `${hot.pct}%` };
}
