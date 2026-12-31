/**
 * The pause announcement of last resort (USAGE-36): when neither the push nor
 * the owner's alert command reached anyone, the text goes through the app's
 * scheduled-delivery adapter to the owner destination (the same road as the
 * decision digest), so it lands on a channel somebody reads. With no adapter
 * configured nothing can leave the app, and the caller falls back to the bell.
 */
import type { DeliveryState } from "../schedule/deliver/registry";
import type { Sender } from "../schedule/deliver/send";
import type { DeliverySettings } from "../../server/schedule/deliver/settings";

export interface PauseFallbackDeps {
  sender: Sender | ((request: Parameters<Sender>[0]) => Promise<DeliveryState>);
  settings: () => DeliverySettings;
  now?: () => number;
}

/** Resolves true when the delivery adapter took the text; false when nothing left the app. */
export async function deliverPauseToOwner(d: PauseFallbackDeps, projectId: string, title: string, text: string): Promise<boolean> {
  const config = d.settings();
  if (!config.adapter || !config.owner) return false;
  const key = `project-pause-unreached:${projectId}:${(d.now ?? Date.now)()}`;
  try {
    const state = await d.sender({ key, kind: "alert", text: `${title}\n${text}`, values: { ...config.owner, title, jobId: "", runId: "" } });
    return state === "delivered" || state === "unknown";
  } catch (err) {
    console.warn("[project-pause] owner delivery fallback failed:", (err as Error).message);
    return false;
  }
}
