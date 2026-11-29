/**
 * THE 15 s BEAT RELEASES SNOOZED CARDS.
 * @covers KANBAN-128
 *
 * Card 68c4eb9c: a release wired only at boot never fires again. The dispatcher
 * boot cannot be imported by a test (it starts the server), so the wiring is read
 * from source: put `announceTick` back in place of the wrapped beat and this goes
 * red while every helper test stays green.
 */
import { describe, expect, test } from "bun:test";
import { readServerSource } from "../../tests/helpers/server-source";

describe("the 15 s beat releases snoozed cards", () => {
  test("dispatcher.ts hands wakeBeat(releaseWakingCards, announceTick) to the schedule engine", () => {
    expect(readServerSource()).toMatch(
      /scheduleEngine\.start\(isThisServerPrimary,\s*wakeBeat\(releaseWakingCards,\s*announceTick\)\)/,
    );
  });
});
