/**
 * THE PULL REQUEST CI AT THE DOOR OF REVIEW, on a board with no commands of its
 * own. Such a board has no checks round, so nothing held a delivery back: it
 * entered review with a red or unfinished CI, and whatever reviews cards in
 * review spent a run on it. A reviewer outside this server (a launcher that
 * picks up review cards) only sees the status, so the status is what waits.
 *
 * The wait ends: its deadline is written on the card per delivered commit, and
 * neither a restart nor a redelivery of the same commit starts it over.
 */
import { REVIEW_CI_DEADLINE_MS, REVIEW_CI_NOTE_PREFIX, ciRedMessage, readReviewCi, type ReviewCi } from "./review-ci-gate";
import { spawnCapped } from "./ci-evidence";
import { ChecksInterruptedError } from "./checks-gate";
import { reviewChecksStopping } from "./review-checks-brakes";
import type { ReviewWaitStore } from "./node-review-gate";

/** How often a CI that has not concluded is read again. */
export const ENTRY_CI_POLL_MS = 60_000;
/** Head of the wait key on the card: a delivery holding one is only waiting on GitHub. */
export const ENTRY_CI_WAIT_KEY = "pr:";

/** What GitHub settled on: a `waiting` never comes out. */
export type EntryCi = Exclude<ReviewCi, { kind: "waiting" }>;

export interface EntryCiDelivery {
  repo: string;
  branch: string;
  commit: string;
}

export interface EntryCiDeps {
  store: ReviewWaitStore;
  /** A comment on the card about this gate; it replaces the previous one. */
  note(taskId: string, content: string): void;
  run?: (argv: string[], cwd: string) => Promise<{ code: number; out: string }>;
  pollMs?: number;
}

/** What the author must read, or null when the delivery may go on to review. */
export function entryCiRefusal(ci: EntryCi, commit: string): string | null {
  if (ci.kind === "red") return ciRedMessage(commit, ci.name);
  if (ci.kind === "go" && ci.conflict) {
    return `The pull request of \`${commit.slice(0, 8)}\` conflicts with main, so GitHub cannot run its CI. Rebase your branch on \`origin/main\`, push and put the card back in review.`;
  }
  return null;
}

export function createEntryCiGate(deps: EntryCiDeps) {
  const pollMs = deps.pollMs ?? ENTRY_CI_POLL_MS;
  const note = (taskId: string, text: string): void => {
    try { deps.note(taskId, `${REVIEW_CI_NOTE_PREFIX} ${text}`); } catch { /* the gate counts more than its note */ }
  };

  /** Resolves when GitHub has settled or the deadline passed; null = the card left this delivery meanwhile. */
  return async function waitForEntryCi(taskId: string, d: EntryCiDelivery, alive: () => boolean): Promise<EntryCi | null> {
    const key = `${ENTRY_CI_WAIT_KEY}${d.commit}`;
    const kept = deps.store.read(taskId);
    const until = kept?.key === key ? kept.until : Date.now() + REVIEW_CI_DEADLINE_MS;
    if (kept?.key !== key) deps.store.write(taskId, key, until);
    const since = new Date(until - REVIEW_CI_DEADLINE_MS).toISOString();
    let said = false;
    for (;;) {
      if (reviewChecksStopping()) throw new ChecksInterruptedError("shutdown");
      if (!alive()) return null;
      const ci = await readReviewCi({ ...d, since, now: Date.now(), run: deps.run ?? spawnCapped });
      const short = d.commit.slice(0, 8);
      if (ci.kind === "waiting") {
        if (!said) note(taskId, `non conclusa su \`${short}\`, la card entra in review quando è verde (attesa fino alle ${new Date(until).toISOString().slice(11, 16)}Z al massimo).`); // allow-italian: user-facing board comment
        said = true;
        await Bun.sleep(Math.max(0, Math.min(pollMs, until - Date.now())));
        continue;
      }
      // An expired wait stays on the card: the same commit delivered again does not wait a second hour.
      if (ci.kind === "expired") note(taskId, `attesa scaduta su \`${short}\` (${ci.why}): entra in review senza verde, tocca a una persona guardare la CI e decidere.`); // allow-italian: user-facing board comment
      else deps.store.clear(taskId);
      if (ci.kind === "unread") note(taskId, "non letta (nessuna PR aperta o GitHub non risponde). Entra in review senza."); // allow-italian: user-facing board comment
      else if (ci.kind === "red") note(taskId, `rossa su \`${short}\` (\`${ci.name}\`): la consegna torna all'agente.`); // allow-italian: user-facing board comment
      else if (ci.kind === "go" && ci.conflict) note(taskId, `la PR di \`${short}\` è in conflitto con main: la consegna torna all'agente.`); // allow-italian: user-facing board comment
      else if (ci.kind === "go" && said) note(taskId, `conclusa su \`${short}\`, la card va in review.`); // allow-italian: user-facing board comment
      return ci;
    }
  };
}
