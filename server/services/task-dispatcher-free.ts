/**
 * Which selection a launch really runs, once the free-models rule has spoken.
 *
 * Kept out of task-dispatcher-launch.ts on purpose: the rule is one question
 * (free or paid, and why), and the launcher only needs the answer.
 */
import {
  DEFAULT_FREE_MODEL,
  FREE_RUNTIME,
  countFreeGateRejections,
  freeRouteVerdict,
  isFreeAutoSelection,
  isFreeTaskModel,
} from "../../shared/free-models";
import { taskModelValue } from "../../shared/task-coding-models";

export interface FreeSelectionInput {
  task: { projectId: string; text: string; description?: string | null; model?: string | null };
  boardModel: string | null | undefined;
  boardPath?: string | null;
  comments: ReadonlyArray<{ content?: string | null }>;
  /** Throws when the runtime cannot run that value right now. */
  resolveProvider: (value: string) => unknown;
}

export interface FreeSelection {
  /** The value the launcher goes on with; undefined = plain Auto. */
  selection: string | undefined;
  /** Set when the free rule changed the value, for the log and the thread. */
  note?: string;
}

const FREE_VALUE = taskModelValue(FREE_RUNTIME, DEFAULT_FREE_MODEL);

export function resolveFreeSelection(input: FreeSelectionInput): FreeSelection {
  const raw = input.task.model ?? input.boardModel ?? undefined;
  const wantsFree = isFreeAutoSelection(raw) || isFreeTaskModel(raw);
  if (!wantsFree) return { selection: raw };

  const verdict = freeRouteVerdict({
    board: { id: input.task.projectId, path: input.boardPath },
    text: input.task.text,
    description: input.task.description,
    gateRejections: countFreeGateRejections(input.comments),
  });
  // A paid board choice survives a card-level free choice that the rule refuses.
  const billedFallback = input.boardModel && !isFreeAutoSelection(input.boardModel) && !isFreeTaskModel(input.boardModel)
    ? input.boardModel
    : undefined;
  if (!verdict.free) {
    return { selection: billedFallback, note: `modello a pagamento: ${verdict.reason}` };
  }
  const value = !isFreeTaskModel(raw) ? FREE_VALUE
    : raw!.startsWith(`${FREE_RUNTIME}:`) ? raw! : taskModelValue(FREE_RUNTIME, raw!);
  try {
    input.resolveProvider(value);
  } catch {
    return { selection: billedFallback, note: "modello a pagamento: jcode o free-router non sono pronti" };
  }
  return { selection: value, note: `modello gratuito: ${verdict.reason}` };
}
