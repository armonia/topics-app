/**
 * A message written while a turn runs, handed to the CLI on its stdin.
 *
 * The CLI keeps it and puts it in the conversation at the next tool boundary,
 * saying so with `command_lifecycle` under the uuid the line carried: `started`
 * is the only proof the model has it. One still waiting when the turn ends is
 * taken back with `cancel_async_message`, so that it is read once: by this
 * turn, or by the one the chat route opens for it. The Rust twin is
 * `server-claude-code/src/engine/steer.rs`.
 */
import { openSteerTarget, steerTaken, type SteerItem } from "../../lib/turn-steer";

/** How long the CLI has to answer a take-back. */
const TAKE_BACK_WAIT_MS = 5_000;

export interface TurnSteering {
  /** A line of the CLI's output; anything but a lifecycle one is ignored. */
  heard: (event: unknown) => void;
  /** The turn is over. `stopped`: why, when it did not end by itself. */
  close: (stopped: string | null, alive: () => boolean) => Promise<void>;
}

/** Opens the chat to messages for the turn just written; `write` puts a line on the child's stdin. */
export function steerIntoCli(sessionKey: string, write: (line: string) => void): TurnSteering {
  /** The messages on stdin that the CLI has not said it read, by uuid. */
  const written = new Map<string, SteerItem>();
  let answered: (() => void) | null = null;
  const target = openSteerTarget(sessionKey);
  target.forwardTo((item) => {
    const uuid = crypto.randomUUID();
    written.set(uuid, item);
    try {
      write(JSON.stringify({ type: "user", uuid, message: { role: "user", content: item.text } }) + "\n");
    } catch (err) {
      console.warn(`[claude-code] ${sessionKey}: a steered message was not written:`, err);
    }
  });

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
        target.takeBack(item.id);
      }
      if (written.size === 0) answered?.();
    },
    async close(stopped, alive) {
      const byPerson = stopped === "user";
      // A child that outlives this server still holds its queue.
      const cut = stopped === "server-shutdown";
      if (stopped === null && written.size > 0) {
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
      if (unanswered && !byPerson && !cut && !live) for (const item of written.values()) target.takeBack(item.id);
      target.close({ stoppedByPerson: byPerson, journalLost: unanswered && (cut || (stopped === null && live)) });
    },
  };
}
