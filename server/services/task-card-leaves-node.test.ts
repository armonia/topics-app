/**
 * @covers KANBAN-07
 * A card that needs the Mac must not be fixed to a node again: an agent on the node that says so
 * leaves the card with `requires os:macos` and no machine, and the overflow does not take it back.
 */
import { describe, it, expect } from "bun:test";
import { MACHINE, TASK, dispatch, harness, poll, report } from "./task-dispatcher-remote-node-test-support";
import { machineFitsRequires, overflowEligible } from "./dispatch-overflow";
import { agentSaysNeedsMac, returnEmptyNodeRunToTodo } from "./task-dispatcher-remote-node-empty";

const board = { dispatchOverflow: true, dispatchStayLocal: false };

describe("the agent says the card needs the Mac", () => {
  it("reads the agent's words, not the system's or a person's", () => {
    expect(agentSaysNeedsMac([{ author: "agent", content: "Serve il Mac: qui nessun browser.", kind: "text" }])).toBe(true);
    expect(agentSaysNeedsMac([{ author: "agent", content: "fatto", kind: "text" }])).toBe(false);
    expect(agentSaysNeedsMac([{ author: "system", content: "serve il Mac", kind: "service" }])).toBe(false);
  });

  it("returns the card to the queue with requires os:macos and no machine, and overflow leaves it", async () => {
    const patches: unknown[] = [];
    const task = { id: "t1", machineId: "node-1", requires: null, overflowedAt: "x", text: "x", description: null } as never;
    const done = await returnEmptyNodeRunToTodo({
      svc: {
        get: () => ({ comments: [{ author: "agent", content: "Serve il Mac: nessun browser sul nodo.", kind: "text" }] }),
        update: (a: { patch: unknown }) => { patches.push(a.patch); return {}; },
        addComment: () => undefined,
      } as never,
      releaseAndEmit: () => ({}) as never,
      emit: () => undefined,
      log: () => undefined,
    }, task, "Nodo");
    expect(done).toBe(true);
    expect(patches).toEqual([{ machineId: null, requires: ["os:macos"] }]);
    // The overflow picks only machines that have what the card declares: a Linux node is out.
    expect(machineFitsRequires({ capabilities: { os: "linux" } } as never, ["os:macos"])).toBe(false);
  });
});

describe("overflow keeps visual-proof cards off the nodes", () => {
  it("an undeclared card asking for screenshots is not eligible; a declared list without tool:browser is not either", () => {
    expect(overflowEligible({ machineId: null, text: "Screenshot per visual-proof" }, board, "local")).toBe(false);
    expect(overflowEligible({ machineId: null, text: "Screenshot per visual-proof", requires: [] }, board, "local")).toBe(false);
    expect(overflowEligible({ machineId: null, text: "Screenshot per visual-proof", requires: ["tool:browser"] }, board, "local")).toBe(true);
    expect(overflowEligible({ machineId: null, text: "Rinomina una funzione" }, board, "local")).toBe(true);
  });
});

describe("a card that leaves the node while its run is alive", () => {
  it("cancels the run on the node at the next poll", async () => {
    const h = harness({ readRun: async () => report({ status: "in_progress", dispatchState: "working" }) });
    h.seed();
    await dispatch(h);
    expect(h.calls).not.toContain("cancel:run-1");

    h.db.run("UPDATE tasks SET machine_id = NULL WHERE id = ?", [TASK]);
    await poll(h);

    expect(h.calls).toContain("cancel:run-1");
  });
});

describe("a wait declared on the node for another machine", () => {
  const macCaps = { os: "macos" as const, tools: [], secrets: [] };
  const windowsCaps = { os: "windows" as const, tools: [], secrets: [] };
  const waitNote = (content: string) => ({ id: "n1", author: "agent", content, kind: "comment", createdAt: "2026-09-06T10:00:01.000Z" });

  async function waitingOnWindows(over: { requires?: string[]; note: string }) {
    let waiting = false;
    const h = harness(
      {
        readRun: async () => waiting
          ? report({ status: "todo", dispatchState: "waiting", comments: [waitNote(over.note)], requires: over.requires })
          : report(),
      },
      {
        localCapabilities: () => macCaps,
        overflowMachines: () => [{ id: MACHINE, name: "PC", online: true, capabilities: windowsCaps }] as never,
      },
    );
    h.seed();
    await dispatch(h);
    await poll(h);
    waiting = true;
    await poll(h);
    return h;
  }

  it("takes the node's requires, drops the pin and does not pick Windows again", async () => {
    const h = await waitingOnWindows({ requires: ["os:macos"], note: "In attesa: la build si firma solo di là." });

    expect(h.task().requires).toEqual(["os:macos"]);
    expect(h.task().machineId).toBeNull();
    // Not deferred: the card starts here, on the Mac, on a local turn.
    expect(h.turns).toHaveLength(1);

    h.advance(24 * 60 * 60_000);
    await dispatch(h);
    expect(h.created).toHaveLength(1);
    expect(h.task().machineId).toBeNull();
  });

  it("reads the wait's own words when the node declared nothing", async () => {
    const h = await waitingOnWindows({ note: "In attesa: Serve il nodo macOS per provare la app." });

    expect(h.task().requires).toEqual(["os:macos"]);
    expect(h.task().machineId).toBeNull();
  });

  it("keeps the pin for a wait that names no other machine", async () => {
    const h = await waitingOnWindows({ requires: ["os:windows"], note: "In attesa: la CI del ramo." });

    expect(h.task().status).toBe("todo");
    expect(h.task().dispatchState).toBe("waiting");
    expect(h.task().requires).toEqual(["os:windows"]);
    expect(h.task().machineId).toBe(MACHINE);
  });
});
