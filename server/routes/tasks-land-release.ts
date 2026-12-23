/**
 * The release after a land, shared by the two ways a land reaches main: the local merge
 * (`tasks-land.ts`) and a pull request GitHub's merge queue merged, which the next land
 * finds already on main (`tasks-land-proof.ts`). Until 17/12 only the first asked for it:
 * from 15/12 every land went through the queue and none reached production.
 */
import type { TaskService } from "../services/tasks";
import type { TasksRouterOpts } from "./tasks-opts";
import { requestMainRelease } from "../lib/release-deploy";

/** True when release mode took the land (a release started, or main is already released or in flight). */
export async function releaseLandedMain(
  svc: TaskService, opts: TasksRouterOpts | undefined, taskId: string, repoPath: string, commit: string | null,
): Promise<boolean> {
  const ask = opts?.releaseMain ?? ((repo: string, sha: string | null) => requestMainRelease(repo, sha));
  const out = await ask(repoPath, commit).catch((err) => {
    console.warn(`[land] release request failed for ${taskId}:`, err);
    return "off" as const;
  });
  if (out === "started") {
    // Release mode (server/lib/release-deploy.ts): client and server go live
    // together, from an immutable release of main, not from the checkout.
    svc.addComment({
      taskId, author: "system", kind: "service",
      content: "Rilascio avviato: main diventa una release immutabile (build, cancello, smoke) e il server passa lì quando è pronta. Una build rotta lascia la release di adesso.",
    });
  } else if (out === "already") {
    svc.addComment({
      taskId, author: "system", kind: "service",
      content: "Rilascio: questo main è già nella release in corso o in quella avviata da un'altra card atterrata insieme. Nessun secondo rilascio.",
    });
  }
  return out !== "off";
}
