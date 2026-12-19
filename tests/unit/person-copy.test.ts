/**
 * System texts for people carry no hash, path, ISO time or tool name.
 * @covers PERSON-COPY-01
 */
import { describe, expect, test } from "bun:test";
import * as copy from "../../shared/person-copy";
import { NODE_COMMENT_NOTE } from "../../server/services/node-late-comment";
import { formatChecksThreadSummary } from "../../server/services/review-checks";
import { buildAnnouncement } from "../../server/push-triggers";
import { DIGEST_NAME, REPLY_HINT } from "../../server/digest/render";
import { GROUP_AUTOMATIONS, GROUP_WAITING } from "../../server/digest/items";

// Inventory: every system text a person reads in a card thread (card 5444ec4d).
// The inputs have the shape of the real data that used to leak into the text.
const run = (o: Record<string, unknown>) =>
  ({ name: "typecheck", cmd: "bun run typecheck", ok: false, code: 2, ms: 1000, tail: "", ...o }) as never;

const TEXTS: Array<[string, string]> = [
  ["duplicatePreview", copy.duplicatePreviewNote("Revisione testi generati da template")],
  ["runsOnNode", copy.runsOnNodeNote("PC fisso")],
  ["lateComment", `${NODE_COMMENT_NOTE}.`],
  ["nodeKeepsOldCopy", copy.nodeKeepsOldCopyNote("PC fisso")],
  ["branchPlanted", copy.branchFromNodeNote("PC fisso", true)],
  ["branchMissing", copy.branchFromNodeNote("PC fisso", false, "il nodo non risponde")],
  ["ciNoVerdict", copy.ciNoVerdictNote()],
  ["ciNoVerdictLand", copy.ciNoVerdictLandNote()],
  ["alreadyOnMain", copy.alreadyOnMainNote()],
  ["realignedMeasured", copy.realignedMeasuredNote(true)],
  ["realignedMeasured2", copy.realignedMeasuredNote(false)],
  ["staleChecks", copy.staleChecksNote(true)],
  ["staleChecksNone", copy.staleChecksNote(false)],
  ["autoLanded", copy.autoLandedNote()],
  ["addedAfter1", copy.addedAfterDeliveryNote(1)],
  ["addedAfter3", copy.addedAfterDeliveryNote(3)],
  ["notOnBranch", copy.deliveryNotOnBranchNote()],
  ["sessionChanged", copy.sessionChangedNote()],
  ["checksGreen", copy.checksSummaryGreen([])],
  ["checksGreenSkipped", copy.checksSummaryGreen(["e2e"])],
  ["checksRed", formatChecksThreadSummary([run({})])],
  ["checksNotStarted", formatChecksThreadSummary([run({ notMeasured: true })])],
  ["checksSpawn", formatChecksThreadSummary([run({ spawnError: "ENOENT" })])],
  ["nodeBaseMissing", copy.nodeBaseMissingReason()],
  ["nodeBranchCreate", copy.nodeBranchCreateFailedReason()],
  ["wait", copy.waitNote("la CI deve finire", 15, 1)],
  ["waitRepeated", copy.waitNote(null, 20, 3)],
  ["waitedOut", copy.waitedOutNote(4, 5 * 3_600_000, "la CI non risponde")],
  ["waitedOutShort", copy.waitedOutNote(1, 30_000, null)],
  ["punto", `${DIGEST_NAME}\n${REPLY_HINT}\n${GROUP_WAITING} ${GROUP_AUTOMATIONS}`],
  ...pushTexts(),
];

// Notifications: the title and body a person sees, for every kind of fact.
function pushTexts(): Array<[string, string]> {
  const facts = [
    { kind: "review", subject: "s", taskId: "t", taskTitle: "Revisione testi" },
    { kind: "parked", subject: "s", taskId: "t", taskTitle: "Revisione testi", state: "blocked" },
    { kind: "parked", subject: "s", taskId: "t", taskTitle: "Revisione testi", state: "waited_out" },
    { kind: "finished", subject: "s", topicId: "x", name: "Chat" },
    { kind: "error", subject: "s", topicId: "x", name: "Chat" },
    { kind: "waiting", subject: "s", reason: "question", topicId: "x" },
  ] as const;
  return facts.flatMap((f, i): Array<[string, string]> => {
    const a = buildAnnouncement(f as never);
    return a ? [[`push${i}`, `${a.push.title}\n${a.push.body}`]] : [];
  });
}

describe("person-copy: testi per persone", () => {
  for (const [name, text] of TEXTS) {
    test(`${name} non contiene hash, path, ISO, tool`, () => {
      expect(copy.humanTextViolations(text)).toEqual([]);
    });
  }

  test("il rilevatore vede ciò che i vecchi template scrivevano", () => {
    expect(copy.humanTextViolations("Anteprima IDENTICA (md5 `5a175dee`)")).toContain("hash");
    expect(copy.humanTextViolations("corsa `0f7d8323`")).toContain("hash");
    expect(copy.humanTextViolations("in /Users/x/.topics/media/a.png")).toContain("path");
    expect(copy.humanTextViolations("dal 2026-12-18T07:04:00Z")).toContain("iso");
    expect(copy.humanTextViolations("usa `send_to_agent` con agent_id")).toContain("tool");
    expect(copy.humanTextViolations("Per riprendere: `bun run build`")).toContain("tool");
    expect(copy.humanTextViolations("commit deadbeef")).toContain("hash");
    expect(copy.humanTextViolations("copia in /srv/runner-1/_work/x")).toContain("path");
    expect(copy.humanTextViolations("apri `open_browser_pane`")).toContain("tool");
    expect(copy.humanTextViolations("Atterrata. Landa comunque.")).toEqual([]);
  });
});
