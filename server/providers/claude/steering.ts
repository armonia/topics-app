/**
 * A message written while a turn runs, handed to the CLI on its stdin.
 *
 * The CLI keeps it and puts it in the conversation at the next tool boundary,
 * saying so with `command_lifecycle` under the uuid the line carried: `started`
 * is the only proof the model has it. One still waiting when the turn ends is
 * taken back with `cancel_async_message`, so that it is read once: by this
 * turn, or by the one the chat route opens for it. The uuid is kept with the
 * waiting message, so a server that restarts asks the CLI. The Rust twin is
 * `server-claude-code/src/engine/steer.rs`.
 */
import { withMentionNote } from "../../../shared/mention";
import { claimWritten, openSteerTarget, steerSettled, steerTaken, steerWritten, type SteerItem } from "../../lib/turn-steer";

/** How long the CLI has to answer a take-back. */
const TAKE_BACK_WAIT_MS = 5_000;

export interface TurnSteering {
  /** A line of the CLI's output; anything but a lifecycle one is ignored. */
  heard: (event: unknown) => void;
  /** The turn is over. `stopped`: why, when it did not end by itself. */
  close: (stopped: string | null, alive: () => boolean) => Promise<void>;
}

type Write = (line: string) => void;

/** Where a message goes once the CLI is done with it. */
interface Fate {
  /** The CLI does not have it: the chat sends it. */
  takeBack: (item: SteerItem) => void;
  /** From here what is written is only waited for: a later message goes back to the chat. */
  seal: () => void;
  close: (how: { stoppedByPerson: boolean; journalLost: boolean }) => void;
}

/** Follows the lines written on the CLI's stdin until each is accounted for. */
function follow(sessionKey: string, write: Write, written: Map<string, SteerItem>, fate: Fate): TurnSteering {
  let answered: (() => void) | null = null;
  return {
    heard(event) {
      const e = event as { type?: unknown; state?: unknown; command_uuid?: unknown };
      if (e.type !== "command_lifecycle" || typeof e.command_uuid !== "string") return;
      const item = written.get(e.command_uuid);
      if (!item) return;
      if (e.state === "started" || e.state === "completed") {
        written.delete(e.command_uuid);
        steerTaken(sessionKey, [item]);
      } else if (e.state === "cancelled" || e.state === "discarded") {
        // Out of the CLI's queue unread: the queue of the chat has it again.
        written.delete(e.command_uuid);
        fate.takeBack(item);
      }
      if (written.size === 0) answered?.();
    },
    async close(stopped, alive) {
      fate.seal();
      const byPerson = stopped === "user";
      // A child that outlives this server still holds its queue.
      const cut = stopped === "server-shutdown";
      if (stopped === null && written.size > 0 && alive()) {
        for (const uuid of written.keys()) {
          try {
            write(JSON.stringify({ type: "control_request", request_id: `take-back-${uuid}`, request: { subtype: "cancel_async_message", message_uuid: uuid } }) + "\n");
          } catch { /* a dead child: judged below */ }
        }
        await new Promise<void>((done) => {
          const timer = setTimeout(done, TAKE_BACK_WAIT_MS);
          timer.unref?.();
          answered = () => { clearTimeout(timer); done(); };
        });
      }
      // Still unanswered: a child that died never read it (`started` says so
      // before the model is called); a live one that says nothing may have.
      const unanswered = written.size > 0;
      const live = alive();
      if (unanswered && !byPerson && !cut && !live) {
        for (const [uuid, item] of written) { written.delete(uuid); fate.takeBack(item); }
      }
      fate.close({ stoppedByPerson: byPerson, journalLost: unanswered && (cut || (stopped === null && live)) });
    },
  };
}

/** Opens the chat to messages for the turn just written; `write` puts a line on the child's stdin. */
export function steerIntoCli(sessionKey: string, write: Write): TurnSteering {
  /** The messages on stdin that the CLI has not said it read, by uuid. */
  const written = new Map<string, SteerItem>();
  const target = openSteerTarget(sessionKey);
  target.forwardTo((item) => {
    const uuid = crypto.randomUUID();
    written.set(uuid, item);
    // Kept with the message before the CLI has it: a server that dies from here on asks the CLI, never resends blind.
    steerWritten(sessionKey, item, uuid);
    try {
      write(JSON.stringify({ type: "user", uuid, message: { role: "user", content: item.meta.prompt ?? withMentionNote(item.text) } }) + "\n");
    } catch (err) {
      console.warn(`[claude-code] ${sessionKey}: a steered message was not written:`, err);
    }
  });
  return follow(sessionKey, write, written, { takeBack: (item) => target.takeBack(item.id), seal: () => target.seal(), close: (how) => target.close(how) });
}

/**
 * The turn adopted after a restart: what the last server wrote on stdin is
 * still the CLI's, and its journal says what it did with it. Null when it left
 * nothing.
 */
export function resumeCliSteering(sessionKey: string, write: Write): TurnSteering | null {
  const carried = claimWritten(sessionKey);
  if (carried.length === 0) return null;
  const written = new Map(carried.map((c) => [c.uuid, c.item]));
  return follow(sessionKey, write, written, {
    takeBack: (item) => steerSettled(sessionKey, [item], "returned"),
    seal: () => { /* No queue of this process takes messages for an adopted turn. */ },
    close: (how) => { if (how.stoppedByPerson) steerSettled(sessionKey, [...written.values()], "held"); },
  });
}
