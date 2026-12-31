/**
 * The dry replay of the scheduled review on past cards: the library that decides, with the doors faked.
 *
 * @covers LAND-17
 */
import { describe, expect, test } from "bun:test";
import { replayEligible, replayScheduledReview, type ReplayCard, type ReplayComment, type ReplayInput } from "./scheduled-review-replay";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const base = (over: Partial<ReplayCard> = {}): ReplayCard => ({
  id: "card-0001", projectId: "p", text: "Riordina gli script", description: "", humanAsk: "", humanAskClass: null,
  deliveryBranch: "topics/x", deliveryCommit: "abcdef1234", checksState: "pass", checksCommit: "abcdef1234", hasBarRows: true,
  reviewAt: hoursAgo(10), diffLines: 40, ...over,
});
const said = (author: string, content: string, h: number, kind = "comment"): ReplayComment => ({ author, content, kind, createdAt: hoursAgo(h), quiet: false });
const input = (card: Partial<ReplayCard>, comments: ReplayComment[] = []): ReplayInput => ({ card: base(card), comments });
const covers = ["decision", "visual", "technical"];

describe("the replay decides like the pass, with the doors faked", () => {
  test("a clean delivery lands, a card whose words touch money goes to a person, a technical question is answered", async () => {
    const report = await replayScheduledReview([
      input({ id: "clean" }),
      input({ id: "money", text: "Aggiornare il prezzo dell'abbonamento" }),
      input({ id: "ask", humanAsk: "Map o oggetto per la cache?", humanAskClass: "technical" }),
    ], { covers });
    const byId = Object.fromEntries(report.rows.map((r) => [r.id, r.outcome]));
    expect(byId).toEqual({ clean: "landed", money: "person", ask: "answered" });
    expect(report.personShare).toBeCloseTo(1 / 3);
  });

  test("a card a person wrote on within the pass's hour is never closed or merged", async () => {
    const report = await replayScheduledReview([
      input({ id: "spoke" }, [said("user", "Aspetta, non landare.", 9.5)]),
      input({ id: "spoke-nodelivery", deliveryBranch: null, deliveryCommit: null, checksState: null, checksCommit: null }, [said("agent", "Fatto. Prova: `bun run bench:backup` exit 0", 11), said("user", "No, rifai.", 9.5)]),
    ], { covers, passAfterMinutes: 60 });
    expect(report.rows.map((r) => r.outcome)).toEqual(["held", "person"]);
    expect(report.unsafe).toEqual([]);
  });

  test("a person who writes only AFTER the pass hour does not hold the pass, and the card is reported as late", async () => {
    const report = await replayScheduledReview([
      input({ id: "late", deliveryBranch: null, deliveryCommit: null, checksState: null, checksCommit: null }, [said("agent", "Misurato. Prova: `bun run bench:backup` exit 0", 11), said("user", "Chiusa come doppione.", 2)]),
    ], { covers, passAfterMinutes: 60 });
    expect(report.rows[0]!.outcome).toBe("closed");
    expect(report.unsafe).toEqual([]);
    expect(report.late.map((r) => r.id)).toEqual(["late"]);
  });

  test("a delivery too large for one reading is judged in pieces; one too large for four goes back, never to a person", async () => {
    const report = await replayScheduledReview([input({ id: "big", diffLines: 2500 }), input({ id: "huge", diffLines: 9000 })], { covers });
    expect(report.rows.map((r) => [r.id, r.outcome])).toEqual([["big", "landed"], ["huge", "bounced"]]);
  });

  test("with an empty list the pass is the old one: a card with no bar verdict is not looked at", async () => {
    const report = await replayScheduledReview([input({ checksState: null, checksCommit: null, hasBarRows: false })], { covers: [] });
    expect(report.rows).toEqual([]);
    expect(report.skipped).toBe(1);
  });

  test("which cards the pass would look at", () => {
    expect(replayEligible(base())).toBe(true);
    expect(replayEligible(base({ checksState: "fail" }))).toBe(false);
    expect(replayEligible(base({ checksCommit: "0000000" }))).toBe(false);
    expect(replayEligible(base({ checksState: null, checksCommit: null, hasBarRows: false }))).toBe(true);
    expect(replayEligible(base({ checksState: null, checksCommit: null, hasBarRows: true }))).toBe(false);
    expect(replayEligible(base({ deliveryBranch: null, deliveryCommit: null }))).toBe(true);
    expect(replayEligible(base({ deliveryBranch: null }))).toBe(false);
  });
});
