/**
 * Un nuovo tentativo sulla stessa card riparte dal lavoro del precedente.
 *
 * Misurato su 7 giorni (fine 2026-11): 56 card con più tentativi bruciavano
 * 11,3M dei 19,4M token delle card. Il giro tipico: l'agente committa, dichiara
 * un'attesa (pre-review rosso per carico, quota), la card torna in `todo`, e il
 * lancio successivo apriva un worktree NUOVO da main con una chat nuova: il
 * nuovo agente rifaceva da zero lo stesso commit, anche nove volte di fila.
 *
 * Qui si sceglie da dove parte il worktree del nuovo tentativo:
 * 1. il worktree del tentativo precedente, se esiste ancora (stesso ramo);
 * 2. altrimenti un worktree nato dal ramo del precedente, se il ramo c'è;
 * 3. altrimenti da zero, come prima.
 */
import type { TaskAttempt, TaskAttemptStore } from "./task-attempts";

export interface CarriedWorktree {
  worktreeId: string;
  /** Il ramo da cui il lavoro riparte; null = worktree nuovo da zero. */
  carriedBranch: string | null;
  /** true = stessa cartella del precedente, false = cartella nuova. */
  reused: boolean;
}

/** L'ultimo tentativo con un worktree il cui lavoro è ancora della card. */
export function previousAttemptWithWorktree(attempts: TaskAttempt[]): TaskAttempt | null {
  const usable = attempts
    // scartato = l'umano ha scelto un altro tentativo: quel lavoro non si riprende.
    .filter((a) => a.worktreeId && a.state !== "discarded")
    .sort((a, b) => b.idx - a.idx);
  return usable[0] ?? null;
}

export async function resolveCarriedWorktree(input: {
  taskId: string;
  projectStoreId: string;
  baseBranch?: string | null;
  attempts?: TaskAttemptStore;
  createWorktree: (projectStoreId: string, opts?: { baseBranch?: string }) => Promise<string>;
  worktreeBranch?: (worktreeId: string) => string | null;
  log?: (msg: string, err?: unknown) => void;
}): Promise<CarriedWorktree> {
  const { taskId, projectStoreId, attempts, createWorktree, worktreeBranch, log } = input;
  let prev: TaskAttempt | null = null;
  try { prev = attempts ? previousAttemptWithWorktree(attempts.list(taskId)) : null; } catch { prev = null; }
  if (prev?.worktreeId) {
    let liveBranch: string | null = null;
    try { liveBranch = worktreeBranch?.(prev.worktreeId) ?? null; } catch { liveBranch = null; }
    if (liveBranch) return { worktreeId: prev.worktreeId, carriedBranch: liveBranch, reused: true };
    if (prev.branch) {
      try {
        const worktreeId = await createWorktree(projectStoreId, { baseBranch: prev.branch });
        return { worktreeId, carriedBranch: prev.branch, reused: false };
      } catch (err) {
        // Ramo sparito (potato o atterrato): si riparte da zero, come prima.
        log?.(`ripresa dal ramo ${prev.branch} non riuscita per ${taskId}`, err);
      }
    }
  }
  const worktreeId = await createWorktree(projectStoreId, input.baseBranch ? { baseBranch: input.baseBranch } : undefined);
  return { worktreeId, carriedBranch: null, reused: false };
}

/** La riga che il nuovo agente legge per prima: c'è già lavoro, non rifarlo. */
export function carryOverKickoffNote(branch: string): string {
  return `A previous attempt on this card already worked on branch \`${branch}\` and its commits are in your working tree. ` +
    "Read `git log main..HEAD` and the card's comments first, then continue from there: do not redo work that is already committed.\n\n";
}

/**
 * Il tentativo precedente ha ancora un turno vivo? Allora un secondo lancio
 * sulla stessa card sarebbe un doppione: due agenti pagati per lo stesso
 * lavoro (e, con la ripresa del worktree, nella stessa cartella).
 */
export function liveAttemptSession(
  attempts: TaskAttempt[],
  isSessionBusy?: (sessionKey: string) => boolean,
): string | null {
  if (!isSessionBusy) return null;
  for (const a of attempts) {
    if (a.state !== "running" || !a.topicId) continue;
    const key = "topic:" + a.topicId.slice(0, 8);
    try { if (isSessionBusy(key)) return key; } catch { /* nel dubbio non si blocca */ }
  }
  return null;
}
