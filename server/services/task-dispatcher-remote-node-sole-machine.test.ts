/**
 * The only machine that fits a card is never skipped when its run stalls: the card
 * stays eligible there, and the SECOND stall goes to review with the reason (15/12:
 * an os:linux card sat in the queue for 6 hours, the cloud being the only Linux machine).
 *
 * Driven through the real dispatcher (`task-dispatcher-overflow.harness`): the overflow
 * places the card, `observeRun` sees the stall, the tick launches it again.
 *
 * @covers KANBAN-76
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { CLOUD, harness } from "./task-dispatcher-overflow.harness";
import { NODE_STALL_MS, NODE_STALL_OBSERVE_MS } from "./node-run-stall";

const CARD = "card-linux";
const HEAD = "Unica macchina idonea";
const MAC = { os: "macos" as const, tools: [], secrets: [] };
const LINUX = { os: "linux" as const, tools: [], secrets: [] };
// A run that answers every poll with the same report and never moves.
const STUCK = () => ({ status: "in_progress" as const, dispatchState: "working" as const });

function synced(h: ReturnType<typeof harness>) { setSystemTime(new Date(h.now())); return h; }
afterEach(() => setSystemTime());

function linuxCard(opts: Parameters<typeof harness>[0]) {
  const h = synced(harness({ localCaps: MAC, runReport: STUCK, ...opts }));
  h.seed(CARD);
  h.db.run("UPDATE tasks SET requires = ? WHERE id = ?", [JSON.stringify(["os:linux"]), CARD]);
  return h;
}

/** Launches the card, lets the run stall for real, and polls: the stall closes the run. */
async function stallOnce(h: ReturnType<typeof harness>) {
  await h.tick();
  await h.poll(); // the dispatcher starts watching the report
  h.advance(NODE_STALL_OBSERVE_MS + 60_000);
  synced(h);
  await h.poll();
  h.advance(NODE_STALL_MS + 60_000);
  synced(h);
  await h.poll();
}

describe("unica macchina idonea", () => {
  it("il primo stallo lascia la card idonea sul cloud e la rilancia dal tick; il secondo la porta in review col motivo", async () => {
    const h = linuxCard({ pcOnline: false, pcCaps: MAC });
    await stallOnce(h);

    // The stalled run was cancelled and the card is NOT stuck in the queue: it went out on the cloud again.
    expect(h.cancels).toHaveLength(1);
    let t = h.task(CARD);
    expect(t.overflowSkipMachines ?? []).not.toContain(CLOUD);
    expect(h.thread(CARD)).toContain(HEAD);
    expect(t.status).toBe("in_progress");
    expect(t.machineId).toBe(CLOUD);
    expect(h.created).toHaveLength(2);

    // The agent speaks in the second run: that is not a person, the count stands.
    h.svc.addComment({ taskId: CARD, author: "agent", content: "Sto ancora lavorando." });
    await stallOnce(h);

    t = h.task(CARD);
    expect(t.status).toBe("review");
    expect(t.overflowSkipMachines ?? []).not.toContain(CLOUD);
    expect(h.thread(CARD)).toContain("unica macchina online");
  });

  it("cloud senza posto al lancio: è un'attesa, la card resta in coda e non va mai in review", async () => {
    let full = true;
    let refused = 0;
    const h = linuxCard({
      pcOnline: false, pcCaps: MAC,
      createRunError: () => {
        if (!full) return null;
        refused += 1;
        return Object.assign(new Error("x: spent; y: over pace"), { reason: "cloud_wait" });
      },
    });
    // Past the 30 minute hold each round, so every tick really asks the cloud again.
    for (let i = 0; i < 3; i++) {
      await h.tick();
      h.advance(31 * 60_000);
      synced(h);
    }
    expect(refused).toBeGreaterThanOrEqual(2);
    expect(h.task(CARD)).toMatchObject({ status: "todo", machineId: CLOUD, dispatchError: "x: spent; y: over pace" });
    expect(h.task(CARD).overflowSkipMachines ?? []).not.toContain(CLOUD);
    expect(h.thread(CARD)).not.toContain(HEAD);

    full = false;
    h.advance(60 * 60_000);
    synced(h);
    await h.tick();
    expect(h.task(CARD).status).toBe("in_progress");
  });

  it("una persona che scrive tra i due stalli riporta il conteggio a zero", async () => {
    const h = linuxCard({ pcOnline: false, pcCaps: MAC });
    await stallOnce(h);
    h.svc.addComment({ taskId: CARD, author: "user", content: "Riprova pure." });
    await stallOnce(h);

    expect(h.task(CARD).status).toBe("in_progress");
    expect(h.created).toHaveLength(3);
    expect(h.task(CARD).overflowSkipMachines ?? []).not.toContain(CLOUD);
  });

  it("con un'altra macchina idonea online la macchina in stallo si esclude come prima", async () => {
    const h = linuxCard({ pcOnline: true, pcCaps: LINUX });
    await stallOnce(h);

    expect(h.task(CARD).overflowSkipMachines?.length).toBeGreaterThan(0);
    expect(h.thread(CARD)).not.toContain(HEAD);
  });

  it("l'altra macchina idonea è offline: non conta, il cloud resta idoneo", async () => {
    const h = linuxCard({ pcOnline: false, pcCaps: LINUX });
    await stallOnce(h);

    expect(h.task(CARD).overflowSkipMachines ?? []).not.toContain(CLOUD);
  });

  it("la macchina locale conta: se soddisfa i requires il cloud si esclude", async () => {
    const h = linuxCard({ pcOnline: false, pcCaps: MAC, localCaps: LINUX });
    h.db.run("UPDATE tasks SET stay_local = 0 WHERE id = ?", [CARD]);
    await stallOnce(h);

    expect(h.thread(CARD)).not.toContain(HEAD);
  });
});
