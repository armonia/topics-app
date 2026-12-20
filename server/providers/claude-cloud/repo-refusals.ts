// The memory of the repositories the Claude GitHub app refuses, per «account + repository», each
// with its expiry. A refusal is about ONE account: with a rotation the repository is off the cloud
// only while EVERY account that may launch has a live refusal (17/12/2026: one account without the
// GitHub link emptied the cloud for a whole project for six hours, in silence).

/** Every account that may launch refuses the repository: who, until when (epoch ms). */
export interface RepoRefusal {
  repo: string;
  accounts: Array<{ account: string | null; untilMs: number }>;
}

export function createRepoRefusals(opts: { now: () => number; holdMs?: number }) {
  const holdMs = opts.holdMs ?? 6 * 3_600_000;
  const until = new Map<string, number>();
  const key = (account: string | null, slug: string) => `${account ?? "?"}\n${slug}`;
  const live = (account: string | null, slug: string): number | null => {
    const u = until.get(key(account, slug));
    return u !== undefined && u > opts.now() ? u : null;
  };
  return {
    /** This account was refused this repository just now. */
    refuse(account: string | null, slug: string): void { until.set(key(account, slug), opts.now() + holdMs); },
    /** The expiry of this account's refusal of the repository, or null when none is still valid. */
    live,
    /** The refusals of every account in `accounts`, or null as soon as one of them can still clone. */
    ofAll(accounts: ReadonlyArray<string | null>, slug: string): RepoRefusal | null {
      const out: RepoRefusal["accounts"] = [];
      for (const account of accounts) {
        const u = live(account, slug);
        if (u === null) return null;
        out.push({ account, untilMs: u });
      }
      return out.length > 0 ? { repo: slug, accounts: out } : null;
    },
  };
}
