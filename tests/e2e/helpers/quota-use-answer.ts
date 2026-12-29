/** The Usage page's reading with placeholder names: 146 points in seven days, 24% more than usual. */
import type { QuotaUse, QuotaUsePart, QuotaUseRow } from "../../../shared/quota-use";

const DAY = 86_400_000;
const part = (kind: QuotaUsePart["kind"], points: number, name = "", count = 1): QuotaUsePart => ({ kind, key: name || null, name, points, count });
const row = (name: string, points: number, parts: QuotaUsePart[] = [], o: Partial<QuotaUseRow> = {}): QuotaUseRow =>
  ({ kind: "item", key: name, name, points, parts, lastAtMs: Date.now() - 9 * 60_000, calls: 40, chats: [], ...o });
const nameless = (kind: "none" | "unseen", points: number): QuotaUseRow => row("", points, [], { kind, key: null });

export function quotaUseAnswer(days: number): QuotaUse {
  const now = Date.now();
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const used = [16, 9, 7, 30, 32, 35, 17];
  const usual = [20, 10, 8, 22, 22, 23, 13];
  return {
    days: days as QuotaUse["days"], sinceMs: midnight - (days - 1) * DAY, at: now, read: true, readFromMs: midnight - 70 * DAY, pendingDays: 0, total: 146,
    views: {
      project: [
        row("acme-web", 58, [part("auto", 41), part("hand", 17)], { chats: [{ topicId: "t1", title: "Prezzi nuovi", points: 21 }] }),
        row("acme-api", 31, [part("auto", 31)]), row("studio-x", 25, [part("hand", 25)]), row("acme-docs", 14, [part("hand", 14)]),
        row("acme-mobile", 4, [part("auto", 4)]), row("studio-shop", 3, [part("auto", 3)]), row("acme-infra", 1, [part("auto", 1)]), nameless("none", 7), nameless("unseen", 3),
      ],
      account: [row("lavoro@example.com", 96, [part("current", 92), part("before", 4)], { calls: null }), row("riserva@example.com", 38, [part("current", 31), part("before", 7)], { calls: null }), row("terzo@example.com", 12, [part("current", 12)], { calls: null })],
      model: [row("claude-opus-5-5", 91, [part("project", 44, "acme-web"), part("project", 23, "acme-api"), part("project", 14, "studio-x"), part("rest", 10, "", 4)]), row("claude-sonnet-5-5", 41), row("claude-haiku-5-5", 11), nameless("unseen", 3)],
      person: [row("Persona A", 97, [part("request", 21, "Rifai la pagina dei prezzi"), part("request", 13, "Controlla i pagamenti falliti"), part("request", 9, "Aggiorna la guida"), part("rest", 54, "", 48)]), row("Persona B", 29), row("Persona C", 12), nameless("none", 5), nameless("unseen", 3)],
    },
    week: used.map((u, i) => ({ dayMs: midnight - (6 - i) * DAY, used: u, usual: usual[i]!, weeks: 4 })),
    pace: { pointsPerHour: 1.1, hoursRead: 24, lastReadMs: now - 3 * 60_000, reliable: true },
  };
}
