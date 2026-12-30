/**
 * A COMMAND TOPICS ITSELF KEEPS WAITING, said on its own row (CHAT-TOOL-16).
 *
 * Two brakes hold a native command while its row reads "running": the
 * machine-wide line of heavy commands (it has not started yet) and the freeze
 * under load (it is stopped with SIGSTOP). Neither lets it print, so the open row
 * showed nothing at all. Measured on 28/12 over 1,667 results: 20 had stood in
 * line, half of them for more than 344 s, and 50 had been frozen, up to 250 s.
 *
 * The process that runs the command knows both, so it says so where the row
 * already looks: the LAST LINE of the running tail (`stream:tool_update`). That
 * tail replaces itself, is kept for a window that opens later (CHAT-TOOL-11) and
 * never enters the result, so nothing else on the wire has to change.
 *
 * Written by `server/providers/native/tools.ts`, `native/turn-host/src/bash.rs`
 * and `native/server-native-agent/src/tools/bash.rs`; read by the chat row.
 */
export type HeldState = "queued" | "frozen";

export interface HeldCommand {
  state: HeldState;
  /** Epoch ms at which the wait began. */
  since: number;
}

export function heldLine(state: HeldState, since: number): string {
  return `[topics: ${state} since ${since}]`;
}

/** The tail with the held line under it, or the tail alone when nothing holds the command. */
export function withHeldLine(tail: string, line: string | undefined): string {
  if (!line) return tail;
  return tail === "" || tail.endsWith("\n") ? tail + line : `${tail}\n${line}`;
}

/** How much of a page has arrived so far, on the same line of the same tail (CHAT-TOOL-20). */
export function receivedLine(bytes: number): string {
  return `[topics: received ${bytes}]`;
}

const HELD = /(?:^|\n)\[topics: (?:(queued|frozen) since|(received)) (\d+)\]$/;

/** The tail without its last line from Topics, and what that line said. */
export function splitHeldLine(tail: string): { output: string; held?: HeldCommand; received?: number } {
  const m = HELD.exec(tail);
  if (!m) return { output: tail };
  if (m[2]) return { output: tail.slice(0, m.index), received: Number(m[3]) };
  return { output: tail.slice(0, m.index), held: { state: m[1] as HeldState, since: Number(m[3]) } };
}
