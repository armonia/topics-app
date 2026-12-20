/** @covers LAND-15 */
import { describe, expect, test } from "bun:test";
import { MAX_AUTO_BOUNCES, RED_BOUNCE_NOTE, bouncesSinceHuman, isSystemSendBack, nodePreReviewBounces, nodePreReviewExhaustedReason, nodePreReviewRedMessage, redBounceMessage, redBounceVerdict } from "./red-bounce";
import { formatStatusEvent } from "../../shared/board";
import { workRefReason } from "./work-ref-gate";

const red = { status: "review", checksState: "fail", checksCommit: "502cba06aa", deliveryCommit: "502cba06aa11" };
const note = (round: number) => ({ author: "system", kind: "service", content: `${RED_BOUNCE_NOTE} (giro ${round})` });

describe("redBounceVerdict", () => {
  test("a red review card on its delivered commit goes back to the agent", () => {
    expect(redBounceVerdict(red, [], { turnLive: false })).toEqual({ bounce: true, round: 1 });
  });

  test("green, unmeasured, running or another status never bounce", () => {
    for (const checksState of ["pass", "unknown", "running", null]) {
      expect(redBounceVerdict({ ...red, checksState }, [], { turnLive: false }).bounce).toBe(false);
    }
    expect(redBounceVerdict({ ...red, status: "in_progress" }, [], { turnLive: false }).bounce).toBe(false);
    expect(redBounceVerdict({ ...red, archived: true }, [], { turnLive: false }).bounce).toBe(false);
  });

  test("a red measured on another commit is history, not a verdict", () => {
    expect(redBounceVerdict({ ...red, checksCommit: "aaaaaaa1" }, [], { turnLive: false }).bounce).toBe(false);
    expect(redBounceVerdict({ ...red, checksCommit: null }, [], { turnLive: false }).bounce).toBe(false);
  });

  test("a realign that conflicted is about the delivered branch even with no commit stamped", () => {
    expect(redBounceVerdict({ ...red, checksCommit: null, failedCheck: "realign" }, [], { turnLive: false }).bounce).toBe(true);
    expect(redBounceVerdict({ ...red, checksCommit: null, failedCheck: "gates:fast" }, [], { turnLive: false }).bounce).toBe(false);
  });

  test("an open agent turn is not interrupted", () => {
    expect(redBounceVerdict(red, [], { turnLive: true }).bounce).toBe(false);
  });

  test("after the cap the card waits for a person, and a person's word resets the count", () => {
    const three = [note(1), note(2), note(3)];
    const v = redBounceVerdict(red, three, { turnLive: false });
    expect(v).toMatchObject({ bounce: false, exhausted: true });
    const afterHuman = [...three, { author: "user", kind: "comment", content: "prova così" }];
    expect(redBounceVerdict(red, afterHuman, { turnLive: false })).toEqual({ bounce: true, round: 1 });
    expect(bouncesSinceHuman(three)).toBe(MAX_AUTO_BOUNCES);
  });

  test("a comment written through the API or MCP is not a person and does not reset the count", () => {
    const three = [note(1), note(2), note(3)];
    for (const origin of ["api", "mcp"]) {
      const withBot = [...three, { author: "user", kind: "comment", origin, content: "check" }];
      expect(bouncesSinceHuman(withBot)).toBe(MAX_AUTO_BOUNCES);
      expect(redBounceVerdict(red, withBot, { turnLive: false })).toMatchObject({ bounce: false, exhausted: true });
    }
    for (const origin of ["interface", null]) {
      expect(bouncesSinceHuman([...three, { author: "user", kind: "comment", origin, content: "ok" }])).toBe(0);
    }
  });

  test("the message carries the round and the failing output", () => {
    const m = redBounceMessage(2, "**Checks pre-review ROSSI**: `gates:fast` exit 1.");
    expect(m.startsWith(RED_BOUNCE_NOTE)).toBe(true);
    expect(m).toContain("giro 2 di 3");
    expect(m).toContain("gates:fast");
  });
});

describe("node delivery refused before review", () => {
  const RED = workRefReason("commit c0ffeec: no `Req:` or `Change:` trailer");
  const refusal = (round: number) => ({ author: "system", kind: "comment", content: nodePreReviewRedMessage(round, RED) });
  const status = (from: string, to: string, author = "dispatcher") => ({ author, kind: "status", content: formatStatusEvent(from, to) });

  test("the refusal is a send-back the agent reads, with the check's own text", () => {
    expect(isSystemSendBack(refusal(1).content)).toBe(true);
    expect(refusal(1).content).toContain("git commit --allow-empty");
  });

  test("the refusals of the delivery in course are counted, the requeues between them are not a reset", () => {
    const thread = [refusal(1), status("in_progress", "todo"), status("todo", "in_progress"), refusal(2), status("in_progress", "todo")];
    expect(nodePreReviewBounces(thread)).toBe(2);
  });

  test("a card sent back from review starts its new delivery from zero", () => {
    const thread = [refusal(1), refusal(2), refusal(3), status("in_progress", "review"), status("review", "in_progress", "system"), refusal(1)];
    expect(nodePreReviewBounces(thread)).toBe(1);
  });

  test("the parking reason is one line that names the cap and the check", () => {
    const why = nodePreReviewExhaustedReason("Portatile", RED);
    expect(why).not.toContain("\n");
    expect(why).toContain(`${MAX_AUTO_BOUNCES} volte`);
    expect(why).toContain("spec-flow D24");
  });
});
