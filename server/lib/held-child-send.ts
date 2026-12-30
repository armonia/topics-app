/**
 * `send_to_agent` while the caller's project is paused (project quota brake).
 *
 * A message to a child wakes or re-seeds it: a turn that no person typed, so a
 * paused project does not start it (`services/turn-gate.ts`). The message is
 * not dropped while the server stays up: it waits here, in memory, under the
 * child, and goes out on "Continua". A restart drops it, so the caller sends
 * it again if it did not go out.
 *
 * Several messages to the same child while paused are ONE parked send with
 * their texts joined in order: the gate keeps one thunk per key, and a second
 * message must not replace the first one's words. On "Continua" a busy child is
 * waited for; a refusal that will not end is told to the parent.
 */
import { holdUntilResumed } from "../services/turn-gate";

const pending = new Map<string, string[]>();

/** A refusal that ends by itself: the message waits it out, however long. */
export const CHILD_BUSY = "child_busy";
const DEFAULT_RETRY_MS = 5_000;

const isBusy = async (res: Response) =>
  res.status === 409 && ((await res.clone().json().catch(() => null)) as { code?: unknown } | null)?.code === CHILD_BUSY;

export function holdChildSend(
  projectId: string,
  childId: string,
  input: string,
  /** Sends the joined text through the same route the caller used (the gate passes once the project runs again). */
  replay: (joinedInput: string) => Promise<Response | null>,
  /** Told what was not delivered and why: the parent must know. */
  tell: (text: string) => void | Promise<void> = () => {},
  retryMs: number = DEFAULT_RETRY_MS,
): void {
  const list = pending.get(childId) ?? [];
  list.push(input);
  pending.set(childId, list);
  holdUntilResumed(projectId, `child-send:${childId}`, async () => {
    const inputs = pending.get(childId) ?? [];
    pending.delete(childId);
    if (!inputs.length) return;
    const joined = inputs.join("\n\n");
    for (;;) {
      const res = await replay(joined);
      if (res && await isBusy(res)) {
        await new Promise((r) => setTimeout(r, retryMs));
        continue;
      }
      if (res && !res.ok) {
        console.warn(`[held-child-send] ${childId}: the resumed message was refused (HTTP ${res.status})`);
        const why = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
        await tell(`[send_to_agent] The message you sent to sub-agent ${childId} while the project was paused was not delivered: ${typeof why === "string" ? why : `HTTP ${res.status}`}\n\n${joined}`);
      }
      return;
    }
  });
}

/** Whether a message to this child is waiting for its project to resume. */
export function hasHeldChildSend(childId: string): boolean { return pending.has(childId); }

/** @internal Test seam. */
export function resetHeldChildSendsForTests(): void { pending.clear(); }
