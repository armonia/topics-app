/** @covers CHANNEL-ROW-02 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelLive } from "./channel-live";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "channel-live-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const path = join(dir, "c.sqlite");
  writeFileSync(path, "a");
  const state = { feed: "1", health: "ok", wanted: true, reads: 0, frames: 0 };
  const live = createChannelLive({
    path: () => path, signature: () => { state.reads++; return state.feed; }, health: async () => state.health,
    wanted: () => state.wanted, broadcast: () => { state.frames++; },
  });
  return { live, state, touch: (text: string) => writeFileSync(path, text) };
}

test("the first reading speaks, since a window may have read before it; then a message sends one frame, a file that did not move is not opened", async () => {
  const { live, state, touch } = setup();
  await live.tick(); await live.tick();
  expect(state).toMatchObject({ frames: 1, reads: 1 });
  state.feed = "2"; touch("ab");
  await live.tick(); await live.tick();
  expect(state).toMatchObject({ frames: 2, reads: 2 });
});

test("a file that moved for something else says nothing; a service that goes down does", async () => {
  const { live, state, touch } = setup();
  await live.tick();
  touch("abc"); await live.tick();
  expect(state.frames).toBe(1);
  state.health = "WhatsApp down"; await live.tick();
  expect(state.frames).toBe(2);
});

test("nobody to tell: nothing is read", async () => {
  const { live, state } = setup();
  state.wanted = false;
  await live.tick();
  expect(state).toMatchObject({ frames: 0, reads: 0 });
});
