/** The waits for a local fact (file, process, launchd job), kept out of `tool-catalog.ts` (`check:bloat` counts its lines). */
import { httpJson, type ParsedArgs } from "../../scripts/lib/topics-http";

const WRITE_HINTS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

export const LOCAL_WAIT_TOOLS = [
{
  name: "wait_for_local",
  description:
    "Declare that this chat resumes when something happens on the machine that runs Topics, instead of a `sleep` loop: a file exists, contains a text or changes, or a process or a launchd job finishes. Give exactly one of path, pid, launchd_label. The deadline is required (at most 30 days). The server watches and gives you ONE message in this chat with the outcome, or when the deadline passes. No model turn runs while it waits: end your turn after calling it. If the event is already there the call says so and you carry on.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute path of the file or folder to wait for." },
      contains: { type: "string", description: "With path: wait until the file contains this text (its last 64 MB are read)." },
      changed: { type: "boolean", description: "With path: wait until the file is created, written or removed after this call." },
      pid: { type: "number", description: "Wait until this process finishes." },
      launchd_label: { type: "string", description: "macOS: wait until the job of this user with this label is not running." },
      expires_at: { type: "string", description: "The deadline as an ISO time." },
      expires_in_minutes: { type: "number", description: "The deadline as minutes from now, instead of expires_at." },
    },
  },
  annotations: WRITE_HINTS,
},
{
  name: "cancel_local_wait",
  description: "Withdraw a wait made with wait_for_local: no wake follows. Also works after it fired, while its message has not reached this chat yet.",
  inputSchema: { type: "object", properties: { wait_id: { type: "string", description: "The id wait_for_local returned." } }, required: ["wait_id"] },
  annotations: WRITE_HINTS,
},
] as const;

export async function callWaitForLocal(args: ParsedArgs, toolArgs: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (toolArgs?.expires_at === undefined && toolArgs?.expires_in_minutes === undefined) {
    throw new Error("wait_for_local: a deadline is required ('expires_at' or 'expires_in_minutes')");
  }
  const res = await httpJson<{ waitId?: string; status?: string; happened?: string | null; expiresAt?: string }>(
    args, "POST", `/api/sessions/${encodeURIComponent(args.sessionKey)}/local-waits`, toolArgs, fetchImpl,
  );
  if (res?.status === "matched") return `ALREADY there: ${res.happened}. Nothing to wait for: carry on.`;
  return `Waiting (wait ${res?.waitId}, until ${res?.expiresAt ?? "the deadline"}). You will get ONE message in this chat at the outcome or at the deadline, with no model turn in between. End your turn now.`;
}

export async function callCancelLocalWait(args: ParsedArgs, toolArgs: { wait_id?: unknown }, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (typeof toolArgs?.wait_id !== "string" || !toolArgs.wait_id) throw new Error("cancel_local_wait: 'wait_id' (string) is required");
  const res = await httpJson<{ cancelled?: boolean }>(args, "DELETE", `/api/sessions/${encodeURIComponent(args.sessionKey)}/local-waits/${encodeURIComponent(toolArgs.wait_id)}`, undefined, fetchImpl);
  return res?.cancelled ? `Wait ${toolArgs.wait_id} cancelled: no wake will follow.` : `Wait ${toolArgs.wait_id} was not open any more (already completed or cancelled).`;
}
