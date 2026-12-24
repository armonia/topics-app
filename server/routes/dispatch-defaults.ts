/**
 * The global default engine and fallback order on `/api/all-boards/settings`.
 * They live on the reserved '*' row of `board_settings`, and every board with
 * no value of its own inherits them (`getBoardSettings`).
 */
import type { TaskService } from "../services/tasks";
import { GLOBAL_SETTINGS_KEY } from "../services/tasks/shared";
import { isFallbackEngine } from "../../shared/fallback-engines";

export interface DispatchDefaultFields {
  dispatchModel: string;
  dispatchFallbackOrder: string[] | null;
}

export function dispatchDefaultFields(svc: TaskService): DispatchDefaultFields {
  const { dispatchModel, dispatchFallbackOrder } = svc.getBoardSettings(GLOBAL_SETTINGS_KEY);
  return { dispatchModel, dispatchFallbackOrder };
}

export function hasDispatchDefaultPatch(body: unknown): boolean {
  const b = body as { dispatchModel?: unknown; dispatchFallbackOrder?: unknown } | null | undefined;
  return typeof b?.dispatchModel === "string" || Array.isArray(b?.dispatchFallbackOrder) || b?.dispatchFallbackOrder === null;
}

/** Writes only what the body carries. "auto", "", null and [] clear a default. */
export function applyDispatchDefaultPatch(svc: TaskService, body: unknown): void {
  const b = body as { dispatchModel?: unknown; dispatchFallbackOrder?: unknown };
  const order = b.dispatchFallbackOrder;
  svc.updateBoardSettings(GLOBAL_SETTINGS_KEY, {
    dispatchModel: typeof b.dispatchModel === "string" ? b.dispatchModel.trim() : undefined,
    dispatchFallbackOrder: Array.isArray(order) ? order.filter(isFallbackEngine) : order === null ? null : undefined,
  });
}
