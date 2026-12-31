/** The agent's end-of-work declaration: can this chat be closed, or what does it wait for (CHAT-CLOSE-02). */
import { CLOSE_WAIT_KINDS, type CloseState, type CloseWait } from "../../shared/close-state";
import { httpJson, type ParsedArgs } from "../../scripts/lib/topics-http";

/** The kinds an agent can declare; every other `CloseWaitKind` is read by the server from its own records. */
const DECLARABLE_KINDS = ["pr", "card", "person", "time"] as const satisfies readonly (typeof CLOSE_WAIT_KINDS)[number][];
type DeclarableKind = (typeof DECLARABLE_KINDS)[number];

export const CLOSE_STATE_TOOLS = [
{
  name: "declare_close_state",
  description:
    "Call when your work is finished to say whether this chat can be closed. closable offers the person to archive it; waiting lists what it waits for. pr and card waits settle by themselves when those close, a person wait never does. Declare again when this changes. It does not wake you: to be woken on a pull request use wait_for_pr.",
  inputSchema: {
    type: "object",
    properties: {
      state: { type: "string", enum: ["closable", "waiting"], description: "closable: nothing is left here (a card with a description and an acceptance bar carries its own work, do not wait for it). waiting: something is still expected." },
      reason: { type: "string", description: "One short line the person reads." },
      waits: {
        type: "array",
        description: "What is waited for. Required and non-empty when state is waiting, not allowed when closable.",
        items: {
          type: "object",
          properties: {
            kind: { type: "string", enum: [...DECLARABLE_KINDS] },
            repo: { type: "string", description: "pr: owner/name of the repository." },
            number: { type: "number", description: "pr: the pull request number." },
            task_id: { type: "string", description: "card: the board task id (full or 8-char prefix)." },
            who: { type: "string", description: "person: who is waited for." },
            at: { type: "string", description: "time: the moment, as an ISO time." },
            note: { type: "string", description: "Optional short note." },
          },
          required: ["kind"],
        },
      },
    },
    required: ["state", "reason"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
},
] as const;

export interface DeclaredWait {
  kind: DeclarableKind;
  repo?: string;
  number?: number;
  task_id?: string;
  who?: string;
  at?: string;
  note?: string;
}

function fail(message: string): never {
  throw new Error(`declare_close_state: ${message}`);
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** One wait as sent to the server: only the fields its kind owns. */
function parseWait(raw: unknown, index: number): DeclaredWait {
  const at = `waits[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(`${at} must be an object`);
  const input = raw as Record<string, unknown>;
  const kind = DECLARABLE_KINDS.find((k) => k === input.kind);
  if (!kind) fail(`${at}.kind must be one of ${DECLARABLE_KINDS.join(", ")}`);
  const wait: DeclaredWait = { kind };
  if (kind === "pr") {
    const repo = text(input.repo);
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) fail(`${at}.repo (owner/name) is required for a pr wait`);
    const number = Number(input.number);
    if (!Number.isInteger(number) || number <= 0) fail(`${at}.number (positive integer) is required for a pr wait`);
    Object.assign(wait, { repo, number });
  } else if (kind === "card") {
    wait.task_id = text(input.task_id) || fail(`${at}.task_id is required for a card wait`);
  } else if (kind === "person") {
    wait.who = text(input.who) || fail(`${at}.who is required for a person wait`);
  } else {
    const moment = text(input.at);
    if (!/^\d{4}-\d{2}-\d{2}/.test(moment) || Number.isNaN(Date.parse(moment))) fail(`${at}.at (ISO time) is required for a time wait`);
    wait.at = moment;
  }
  const note = text(input.note);
  if (note) wait.note = note;
  return wait;
}

function describeWait(wait: CloseWait): string {
  if (wait.kind === "pr" && wait.repo && wait.prNumber) return `pr ${wait.repo}#${wait.prNumber}`;
  const label = wait.label || wait.at;
  return label ? `${wait.kind} "${label}"` : wait.kind;
}

function describeDeclared(wait: DeclaredWait): string {
  if (wait.kind === "pr") return `pr ${wait.repo}#${wait.number}`;
  return `${wait.kind} "${wait.task_id ?? wait.who ?? wait.at}"`;
}

/** The tool that withdraws each kind of wait a chat makes itself. */
const WITHDRAW_TOOLS: Record<string, string> = { pr: "cancel_pr_wait", local: "cancel_local_wait", mail: "cancel_mail_wait" };

function withdrawHint(waits: ReadonlyArray<{ kind: string }>): string {
  const tools = [...new Set(waits.map((w) => WITHDRAW_TOOLS[w.kind]).filter(Boolean))];
  return tools.length ? ` Withdraw a wait with ${tools.join(", ")}, giving the wait_id returned when you made it.` : "";
}

/** What the agent reads back: the server's verdict, not the echo of its own declaration. */
function answer(declared: "closable" | "waiting", sent: DeclaredWait[], state: CloseState | null | undefined): string {
  if (!state) return "Declared, but this chat shows no close state (archived, or run by a board card).";
  const pending = (state.waits ?? []).map(describeWait).join(", ");
  // A turn is always open while this runs, so `working` alone does not mean the declaration failed.
  const later = state.phase === "working" ? " It shows once this turn ends." : "";
  if (declared === "closable") {
    if (pending) return `Declared closable, but still pending: ${pending}; close or withdraw them, or declare what you wait for.${withdrawHint(state.waits ?? [])}`;
    return state.phase === "working" ? "Declared: it shows once this turn ends." : "Declared: the chat can be closed.";
  }
  if (state.phase === "closable") return "Declared, but nothing you listed is still pending: the chat can be closed.";
  // Cards only, and none left while the turn runs: they are over, or each carries its own work.
  if (state.phase === "working" && !pending && sent.every((w) => w.kind === "card")) return "Declared: nothing you listed holds this chat, it can be closed once this turn ends.";
  return `Declared: waiting for ${pending || sent.map(describeDeclared).join(", ")}.${later}`;
}

export async function callDeclareCloseState(
  args: ParsedArgs,
  toolArgs: { state?: unknown; reason?: unknown; waits?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const declared = toolArgs?.state;
  if (declared !== "closable" && declared !== "waiting") fail("'state' must be closable or waiting");
  const reason = text(toolArgs.reason);
  if (!reason) fail("'reason' (short string) is required");
  const raw = toolArgs.waits ?? [];
  if (!Array.isArray(raw)) fail("'waits' must be an array");
  if (declared === "closable" && raw.length) fail("'waits' is not allowed when state is closable");
  if (declared === "waiting" && !raw.length) fail("'waits' (non-empty array) is required when state is waiting");
  const waits = raw.map(parseWait);
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/close-state`;
  const res = await httpJson<{ state: CloseState | null }>(args, "PUT", path, { state: declared, reason, waits }, fetchImpl);
  return answer(declared, waits, res?.state);
}
