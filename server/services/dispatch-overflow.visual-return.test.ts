/**
 * A card that asks for pictures (card 170399c5, 25/12/2026: delivered from the
 * cloud saying «the images I sent you», with none on the card):
 *  - the bridge's one screenshot does not cover a comparison of a branch;
 *  - a cloud delivery with no pictures does not enter review, with them it does;
 *  - a card that declares Linux and only mentions pictures says why it waits.
 *
 * @covers KANBAN-76
 */
import { describe, expect, it } from "bun:test";
import { bridgeConfig, bridgeCovers } from "./mac-bridge";
import { asksVisualProof } from "./visual-proof-ask";
import { NO_PICTURES_NOTE, PROOF_DIR } from "./cloud-visual-proof";
import { sessionPrompt } from "../providers/claude-cloud/session-prompt";
import { dispatch, flush, harness, poll, report } from "./task-dispatcher-remote-node-test-support";
import { CARD, CLOUD, harness as overflowHarness, settleTwoRounds } from "./task-dispatcher-overflow.harness";

const bridge = () => bridgeConfig({ env: { TOPICS_MAC_BRIDGE: "1" }, home: "/nowhere" });
const COMPARE = "Allega le immagini di confronto della pagina sul ramo.";

describe("what one screenshot covers", () => {
  it("not a comparison, a branch page, two widths or a before/after", () => {
    for (const description of [
      COMPARE,
      "Foto di confronto di un ramo.",
      "Screenshot prima e dopo di https://example.com/page",
      "Screenshot di https://example.com/page a 375 e a 1440",
      "Screenshot della pagina nuova",
    ]) {
      expect([description, asksVisualProof({ description }), bridgeCovers(bridge(), { description })]).toEqual([description, true, false]);
    }
  });

  it("one shot of a public page is covered, and the bar is read too", () => {
    expect(bridgeCovers(bridge(), { description: "Screenshot di https://example.com/page" })).toBe(true);
    expect(bridgeCovers(bridge(), { description: "Screenshot di https://localhost:3000/" })).toBe(false);
    expect(bridgeCovers(bridge(), { text: "Header", bar: "immagini di confronto" })).toBe(false);
  });

  it("the cloud session is told how to send the pictures back", () => {
    const body = { originTaskId: "c1", originUrl: "u", text: "Header", description: COMPARE, model: null, effort: null };
    expect(sessionPrompt(body, "b", "main")).toContain(PROOF_DIR);
    expect(sessionPrompt({ ...body, description: "Rename" }, "b", "main")).not.toContain(PROOF_DIR);
  });
});

const SHOT = "cloud-proof:run-1/before.png";

function cloudDelivery(o: { pictures: () => boolean }) {
  let n = 0;
  const h = harness({
    baseUrl: "claude-cloud://",
    media: { [SHOT]: new Uint8Array([1]) },
    readRun: async () => {
      n += 1;
      // The cloud node's first report of a run is always empty: the lane only primes its mirror on it.
      if (n % 2 === 1) return report();
      return report({
        status: "review", dispatchState: "delivered", deliveryBranch: "claude/card-x", deliveryCommit: "c0ffeec0ffee",
        comments: [
          ...(o.pictures() ? [{ id: `pics-${n}`, author: "system", kind: "service" as const, content: "Immagini della sessione cloud.", createdAt: new Date().toISOString(), media: [SHOT] }] : []),
          { id: `done-${n}`, author: "agent", kind: "delivery" as const, content: "Le immagini che ti ho inviato.", createdAt: new Date().toISOString() },
        ],
      });
    },
  });
  h.seed(undefined, COMPARE);
  return h;
}

async function round(h: ReturnType<typeof harness>) {
  await dispatch(h);
  // The first report primes the mirror, the second brings the delivery.
  await poll(h, 2);
  await flush(40);
}

describe("a cloud delivery of a card that asks for pictures", () => {
  it("with none it does not enter review: the session gets the reason", async () => {
    const h = cloudDelivery({ pictures: () => false });
    await round(h);
    expect(h.task().status).not.toBe("review");
    expect(h.comments().some((c) => c.content.startsWith(NO_PICTURES_NOTE))).toBe(true);
    // Same machine: it is the session's second round, to read why.
    expect(h.task().machineId).toBe("node-1");
    await dispatch(h);
    expect((h.created.at(-1)!.body as { description: string }).description).toContain(NO_PICTURES_NOTE);
  });

  it("with them it enters review, and they are on the card", async () => {
    const h = cloudDelivery({ pictures: () => true });
    await round(h);
    expect(h.task().status).toBe("review");
    expect(h.comments().some((c) => c.media?.some((m) => m.endsWith("before.png")))).toBe(true);
  });

  it("the second time without them the card leaves the cloud", async () => {
    const h = cloudDelivery({ pictures: () => false });
    await round(h);
    await round(h);
    expect(h.task().status).not.toBe("review");
    expect(h.task().machineId).toBeNull();
    expect(h.task().overflowSkipMachines).toContain("node-1");
  });
});

describe("the retry round stays on the cloud", () => {
  it("a cloud card sent back for its pictures is not moved off before its second session", async () => {
    const h = overflowHarness({ cloudCredit: true, pcOnline: true });
    h.seed(CARD, { machineId: CLOUD });
    h.db.run("UPDATE tasks SET bar = ? WHERE id = ?", [COMPARE, CARD]);
    h.svc.addComment({ taskId: CARD, author: "system", content: `${NO_PICTURES_NOTE}.` });
    await h.tick();
    await h.tick();
    expect(h.task(CARD).machineId).toBe(CLOUD);
  });
});

describe("a card that declares Linux and mentions pictures", () => {
  const seed = (description: string, opts: Parameters<typeof overflowHarness>[0]) => {
    const h = overflowHarness({ floor: false, localCaps: { os: "macos", tools: ["browser"], secrets: [] }, ...opts });
    h.seed(CARD);
    h.db.run("UPDATE tasks SET description = ?, requires = ? WHERE id = ?", [description, JSON.stringify(["os:linux"]), CARD]);
    return h;
  };

  it("says why it waits, not «waits for Cloud Claude»", async () => {
    const h = seed("Nel testo si parla di screenshot.", {});
    await settleTwoRounds(h);
    const task = h.task(CARD);
    const said = JSON.stringify(task);
    expect(task.machineId).toBeNull();
    expect(said).toContain("serve Linux e un browser");
    expect(said).not.toContain("aspetta Cloud Claude");
  });

  it("goes to the cloud when the bridge covers the picture", async () => {
    const h = seed("Screenshot di https://example.com/page", { macBridge: { covers: (t) => bridgeCovers(bridge(), t) } });
    await settleTwoRounds(h);
    expect(h.task(CARD).machineId).toBe(CLOUD);
  });
});
