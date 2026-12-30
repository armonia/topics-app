/**
 * The keeper of a held message while its chat works: it posts nothing until the
 * turn is over, then one send at a time. Each message asking by itself every few
 * seconds was thirty thousand refused requests in two and a half hours.
 *
 * @covers CHAT-QUEUE-10, TURN-CEILING-01
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { announceTurnEnded } from "../lib/turn-ended";
import { createIdempotencyCache } from "../lib/idempotency-cache";
import type { AppContext } from "../types";
import { createChatSteering } from "./chat-steer";

const SESSION = "topic:held-storm";

describe("held messages of a chat that is working", () => {
  async function run(open: (state: { streaming: boolean; ledger: boolean }, on: boolean) => void) {
    const state = { streaming: false, ledger: false };
    const turn = (on: boolean) => { open(state, on); if (!on) announceTurnEnded(SESSION); };
    const busy = () => state.streaming || state.ledger;
    let posts = 0;
    let duringATurn = 0;
    const steering = createChatSteering({
      ctx: {
        db: new Database(":memory:"),
        isStreaming: () => state.streaming,
        turnLedger: { isOpen: () => state.ledger },
        getTopicBySessionKey: () => undefined,
      } as unknown as AppContext,
      takenKeys: createIdempotencyCache(),
      bumpTopicActivity: () => {},
      // A post runs a turn of the chat, as the route does.
      route: async () => {
        if (busy()) duringATurn++;
        posts++;
        turn(true);
        setTimeout(() => turn(false), 2);
        return new Response("{}", { status: 200 });
      },
      retryMs: 2,
    });

    turn(true);
    const sends = Array.from({ length: 22 }, (_, n) => steering.resendHeldChat(SESSION, JSON.stringify({
      sessionKey: SESSION, clientMessageId: `storm-${n}`, messages: [{ role: "user", content: `/command ${n}` }],
    })));
    // Hundreds of looks of the timer.
    await Bun.sleep(400);
    expect(posts).toBe(0);
    turn(false);
    await Promise.all(sends);
    expect(posts).toBe(22);
    expect(duringATurn).toBe(0);
  }

  test("a turn with a stream: no post until it ends, then one at a time", async () => {
    await run((state, on) => { state.streaming = on; });
  });

  test("a turn only the ledger knows: the same", async () => {
    await run((state, on) => { state.ledger = on; });
  });
});
