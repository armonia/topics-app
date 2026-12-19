/**
 * @covers LAND-25
 * The delegated sight-ok, read from the card alone (card 7354187b, 18/12): an independent "unire" verdict with
 * non-visual evidence is enough without an image, and checks only need to be not red on the delivered commit.
 */
import { describe, expect, test } from "bun:test";
import { delegatedSightOfCard, nonVisualEvidenceOf, type VisualOkComment } from "./visual-ok-gate";

const REVIEW_AT = "2026-12-18T10:00:00.000Z";
const EVIDENCE_VERDICT = "Verdetto: unire.\nbun test server/x.test.ts esce 0, mutazioni rosse su server/x.ts:42."; // allow-italian: the reviewer's words

const card = (over: { checksState?: string | null; checksCommit?: string | null; text?: string; comments?: VisualOkComment[] } = {}) => ({
  task: {
    status: "review",
    text: over.text ?? "Finestre staccate dei login",
    assignedTopicId: "author-topic",
    deliveryCommit: "abc123456789",
    checksState: over.checksState === undefined ? "pass" : over.checksState,
    checksCommit: over.checksCommit === undefined ? "abc123456789" : over.checksCommit,
    reviewAt: REVIEW_AT,
    previewImage: null,
  },
  comments: over.comments ?? [
    { id: "d1", author: "agent:author-topic", kind: "delivery", content: "Consegna", createdAt: "2026-12-18T10:00:00.000Z" },
    { id: "v1", author: "agent:reviewer-1", content: EVIDENCE_VERDICT, media: [], createdAt: "2026-12-18T11:00:00.000Z" },
  ],
});

describe("delegated sight-ok without a mandatory image", () => {
  test("(a) signed verdict, no media, checks pass: granted", () => {
    const got = delegatedSightOfCard(card());
    expect(got).not.toBeNull();
    expect(got!.reviewer).toBe("agent:reviewer-1");
    expect(got!.verdictId).toBe("v1");
    expect(got!.proofs).toContain("server/x.ts:42");
  });

  test("(b) same as (a) with checks not measured (null): granted", () => {
    expect(delegatedSightOfCard(card({ checksState: null, checksCommit: null }))).not.toBeNull();
  });

  test("(c) red checks on the delivered commit: denied", () => {
    expect(delegatedSightOfCard(card({ checksState: "fail" }))).toBeNull();
    expect(delegatedSightOfCard(card({ checksState: "fail", checksCommit: "abc1234" }))).toBeNull();
  });

  test("a red whose commit is unknown counts as red on the delivered one (fail closed)", () => {
    expect(delegatedSightOfCard(card({ checksState: "fail", checksCommit: null }))).toBeNull();
  });

  test("a red measured on an older commit is stale: the delivered commit is just not measured yet", () => {
    expect(delegatedSightOfCard(card({ checksState: "fail", checksCommit: "deadbeef0000" }))).not.toBeNull();
  });

  test("running, unknown or a pass on another commit do not block it either", () => {
    for (const checksState of ["running", "unknown"]) expect(delegatedSightOfCard(card({ checksState }))).not.toBeNull();
    expect(delegatedSightOfCard(card({ checksState: "pass", checksCommit: "deadbeef0000" }))).not.toBeNull();
  });

  test("no delivered commit: denied", () => {
    const c = card();
    expect(delegatedSightOfCard({ ...c, task: { ...c.task, deliveryCommit: null as unknown as string } })).toBeNull();
  });

  test("(d) verdict written by the delivery's author: denied", () => {
    expect(delegatedSightOfCard(card({ comments: [
      { id: "d1", author: "agent:author-topic", kind: "delivery", content: "Consegna", createdAt: "2026-12-18T10:00:00.000Z" },
      { id: "v1", author: "agent:author-topic", content: EVIDENCE_VERDICT, createdAt: "2026-12-18T11:00:00.000Z" },
    ] }))).toBeNull();
    // A co-author who signed a delivery comment is an author too.
    expect(delegatedSightOfCard(card({ comments: [
      { id: "d1", author: "agent:helper", kind: "delivery", content: "Consegna", createdAt: "2026-12-18T10:00:00.000Z" },
      { id: "v1", author: "agent:helper", content: EVIDENCE_VERDICT, createdAt: "2026-12-18T11:00:00.000Z" },
    ] }))).toBeNull();
  });

  test("(e) a brief asking for the person's eye: denied", () => {
    expect(delegatedSightOfCard(card({ text: "Scelta di prodotto: serve il tuo occhio" }))).toBeNull(); // allow-italian: a brief
  });

  test("(f) a reviewer writing that a human eye is needed: denied", () => {
    expect(delegatedSightOfCard(card({ comments: [
      { id: "v1", author: "agent:reviewer-1", content: EVIDENCE_VERDICT, createdAt: "2026-12-18T11:00:00.000Z" },
      { id: "r2", author: "agent:reviewer-2", content: "Qui serve l'occhio umano sul colore.", createdAt: "2026-12-18T11:30:00.000Z" }, // allow-italian: a reviewer
    ] }))).toBeNull();
  });

  test("a verdict with neither an image nor evidence is still no proof", () => {
    expect(delegatedSightOfCard(card({ comments: [
      { id: "v1", author: "agent:reviewer-1", content: "Verdetto: unire. Mi sembra a posto.", media: ["/tmp/run.log"], createdAt: "2026-12-18T11:00:00.000Z" }, // allow-italian: a reviewer
    ] }))).toBeNull();
  });

  test("an image still counts, as before", () => {
    const got = delegatedSightOfCard(card({ comments: [
      { id: "v1", author: "agent:reviewer-1", content: "Verdetto: unire. Ho guardato lo screenshot.", media: ["/tmp/proof.png"], createdAt: "2026-12-18T11:00:00.000Z" }, // allow-italian: a reviewer
    ] }));
    expect(got?.proofs).toEqual(["/tmp/proof.png"]);
  });

  test("what counts as non-visual evidence", () => {
    expect(nonVisualEvidenceOf("vedi src/a.ts:12 e bun test")).toEqual(["src/a.ts:12", "bun test"]);
    expect(nonVisualEvidenceOf("3 mutations killed")).toEqual(["mutations"]);
    expect(nonVisualEvidenceOf("Ho guardato, mi piace. Ore 10:30.")).toEqual([]); // allow-italian: a reviewer
  });
});
