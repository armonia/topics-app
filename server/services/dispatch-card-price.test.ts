/**
 * THE PRICE OF A CARD IS THE BOARD'S: what its settings make it run.
 *
 * A board that works in place and runs no local check prices its cards at the
 * agent alone; everything else keeps the price list of recent check peaks,
 * which is its floor (4 GB) while no check has run. The reservation the floor
 * line adds for the turns in flight is priced per board too, each turn at the
 * price of ITS board.
 *
 * @covers KANBAN-75
 * @covers MACHINE-36
 * @covers MACHINE-37
 * @covers MACHINE-39
 * @covers HEAVY-REMOTE-01
 */
import { describe, it, expect } from "bun:test";
import { GATES_CI_CHECK, E2E_CI_CHECK, UNIT_CI_CHECK, type ReviewCheck } from "../../shared/board";
import { cardWeightOf, createCardPrices, type CardPriceBoard, type CardPriceTask } from "./dispatch-card-price";
import { CLI_AGENT_PEAK_GB, NATIVE_NO_LOCAL_CHECK_RESERVATION_GB } from "./dispatch-capacity";

const LOCAL_CHECK: ReviewCheck = { name: "unit", cmd: "bun test" };
const IN_PLACE_NO_CHECK: CardPriceBoard = { dispatchUseWorktree: false, reviewChecks: [] };

describe("cardWeightOf: la classe di una card la decide la sua board", () => {
  it("in place e nessun check locale: leggera", () => {
    expect(cardWeightOf(IN_PLACE_NO_CHECK)).toBe("light");
  });

  it("le prove della CI di GitHub non sono check locali: leggera", () => {
    expect(cardWeightOf({ dispatchUseWorktree: false, reviewChecks: [GATES_CI_CHECK, E2E_CI_CHECK] })).toBe("light");
  });

  it("una worktree senza check dichiarati consegna un ramo passando dai cancelli del repo: standard", () => {
    expect(cardWeightOf({ dispatchUseWorktree: true, reviewChecks: [] })).toBe("standard");
  });

  it("una worktree i cui check girano tutti sulla CI di GitHub è leggera: i cancelli pesanti non girano qui", () => {
    expect(cardWeightOf({ dispatchUseWorktree: true, reviewChecks: [UNIT_CI_CHECK, GATES_CI_CHECK, E2E_CI_CHECK] })).toBe("light");
    // The same board with one local command in the list runs it here again.
    expect(cardWeightOf({ dispatchUseWorktree: true, reviewChecks: [GATES_CI_CHECK, LOCAL_CHECK] })).toBe("standard");
    // A heavy card pays the list wherever its checks run.
    expect(cardWeightOf({ dispatchUseWorktree: true, reviewChecks: [GATES_CI_CHECK] }, "heavy")).toBe("standard");
  });

  it("un check locale gira su questa macchina: standard, anche in place", () => {
    expect(cardWeightOf({ dispatchUseWorktree: false, reviewChecks: [LOCAL_CHECK] })).toBe("standard");
    expect(cardWeightOf({ dispatchUseWorktree: false, reviewChecks: [GATES_CI_CHECK, LOCAL_CHECK] })).toBe("standard");
  });

  it("una card segnata pesante è standard, su qualunque board: si prende la macchina da sola", () => {
    expect(cardWeightOf(IN_PLACE_NO_CHECK, "heavy")).toBe("standard");
    expect(cardWeightOf(IN_PLACE_NO_CHECK, "light")).toBe("light");
    expect(cardWeightOf(IN_PLACE_NO_CHECK, null)).toBe("light");
  });

  it("una board che non si conosce si prezza al costo pieno", () => {
    expect(cardWeightOf(null)).toBe("standard");
    expect(cardWeightOf(undefined)).toBe("standard");
  });

  it("con la coda remota impostata, i check pesanti mandati al nodo non sono locali: leggera (HEAVY-REMOTE-01)", () => {
    const queue = "remote-run {cwd} {cmd}";
    const e2e: ReviewCheck = { name: "e2e", cmd: "bun run e2e" };
    const board: CardPriceBoard = { dispatchUseWorktree: true, reviewChecks: [LOCAL_CHECK, e2e] };
    expect(cardWeightOf(board, null, queue)).toBe("light");
    // Without the queue the same board runs both here.
    expect(cardWeightOf(board, null, "")).toBe("standard");
    // A light command that stays here keeps the board standard.
    expect(cardWeightOf({ dispatchUseWorktree: true, reviewChecks: [LOCAL_CHECK, { name: "lint", cmd: "bun run lint" }] }, null, queue)).toBe("standard");
    // A heavy card pays the list wherever its checks run.
    expect(cardWeightOf(board, "heavy", queue)).toBe("standard");
  });
});

function prices(o: {
  boards?: Record<string, CardPriceBoard>;
  tasks?: Record<string, CardPriceTask>;
  peaks?: number[];
  cli?: boolean;
  measured?: Record<string, number>;
  machine?: number | null;
} = {}) {
  const boards: Record<string, CardPriceBoard> = o.boards ?? { quiet: IN_PLACE_NO_CHECK, repo: { dispatchUseWorktree: true, reviewChecks: [] } };
  return createCardPrices({
    peaks: () => o.peaks ?? [],
    isCliRuntime: () => o.cli ?? false,
    board: (projectId) => boards[projectId],
    taskOf: (taskId) => o.tasks?.[taskId],
    measured: (projectId) => o.measured?.[projectId] ?? null,
    machineMeasured: () => o.machine ?? null,
  });
}

describe("priceFor: quanto pesa una card in più", () => {
  it("una board leggera paga l'agente e i suoi comandi, il resto il listino", () => {
    const p = prices();
    expect(p.priceFor("quiet")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
    // An empty list of check peaks reads as the floor of the price list.
    expect(p.priceFor("repo")).toBe(4);
  });

  it("a worktree board with only CI evidence rows pays the agent, not the 4 GB list", () => {
    const boards = { ci: { dispatchUseWorktree: true, reviewChecks: [UNIT_CI_CHECK, GATES_CI_CHECK, E2E_CI_CHECK] } };
    expect(prices({ boards }).priceFor("ci")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
    expect(prices({ boards, cli: true }).priceFor("ci")).toBe(CLI_AGENT_PEAK_GB);
    expect(prices({ boards }).priceFor("ci", "heavy")).toBe(4);
  });

  it("con TOPICS_HEAVY_CHECK_QUEUE la board con soli check pesanti paga l'agente, non il listino (HEAVY-REMOTE-01)", () => {
    const boards = { node: { dispatchUseWorktree: true, reviewChecks: [LOCAL_CHECK, { name: "e2e", cmd: "bun run e2e" }] } };
    const before = process.env.TOPICS_HEAVY_CHECK_QUEUE;
    try {
      process.env.TOPICS_HEAVY_CHECK_QUEUE = "remote-run {cwd} {cmd}";
      expect(prices({ boards }).priceFor("node")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
      process.env.TOPICS_HEAVY_CHECK_QUEUE = "";
      expect(prices({ boards }).priceFor("node")).toBe(4);
    } finally {
      if (before === undefined) delete process.env.TOPICS_HEAVY_CHECK_QUEUE;
      else process.env.TOPICS_HEAVY_CHECK_QUEUE = before;
    }
  });

  it("il listino vale per le board standard e lo muovono i picchi misurati", () => {
    expect(prices({ peaks: [4.5, 4.5, 4.5] }).priceFor("repo")).toBe(4.5);
    // The ceiling stops one outlier from pricing the machine out.
    expect(prices({ peaks: [11, 11, 11] }).priceFor("repo")).toBe(6);
    // The light price does not follow the list.
    expect(prices({ peaks: [4.5, 4.5, 4.5] }).priceFor("quiet")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
  });

  it("una card pesante paga il listino anche su una board leggera", () => {
    const p = prices();
    expect(p.priceFor("quiet", "heavy")).toBe(4);
    expect(p.priceFor("quiet", null)).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
  });

  it("con un agente CLI la card leggera pesa il picco del processo, non il nativo", () => {
    expect(prices({ cli: true }).priceFor("quiet")).toBe(CLI_AGENT_PEAK_GB);
  });

  it("nessuna board in mano, o una lettura che salta: il prezzo caro", () => {
    const p = prices();
    expect(p.priceFor(undefined)).toBe(4);
    expect(p.priceFor(null)).toBe(4);
    expect(p.priceFor("sconosciuta")).toBe(4);
    const broken = createCardPrices({
      peaks: () => [], isCliRuntime: () => false,
      board: () => { throw new Error("db chiuso"); },
      taskOf: () => ({ projectId: "quiet" }),
    });
    expect(broken.priceFor("quiet")).toBe(4);
    const noPeaks = createCardPrices({
      peaks: () => { throw new Error("registro illeggibile"); }, isCliRuntime: () => false,
      board: () => ({ dispatchUseWorktree: true, reviewChecks: [] }),
      taskOf: () => undefined,
    });
    expect(noPeaks.priceFor("repo")).toBe(4);
  });
});

describe("priceFor: il peso misurato della board vince sulle costanti", () => {
  it("una board misurata paga quello che hanno pesato le sue card, leggera o standard", () => {
    const p = prices({ measured: { quiet: 0.5, repo: 0.6 } });
    expect(p.priceFor("quiet")).toBe(0.5);
    expect(p.priceFor("repo")).toBe(0.6);
  });

  it("una card pesante paga il listino anche su una board misurata", () => {
    expect(prices({ measured: { quiet: 0.5, repo: 0.6 } }).priceFor("repo", "heavy")).toBe(4);
  });

  it("finché la board non ha misure, o la misura salta, vale il prezzo della sua classe", () => {
    expect(prices({ measured: { quiet: 0.5 } }).priceFor("repo")).toBe(4);
    const broken = createCardPrices({
      peaks: () => [], isCliRuntime: () => false,
      board: () => ({ dispatchUseWorktree: false, reviewChecks: [] }),
      taskOf: () => undefined,
      measured: () => { throw new Error("misura illeggibile"); },
    });
    expect(broken.priceFor("quiet")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
  });

  it("la prenotazione dei turni in volo usa lo stesso peso misurato", () => {
    const p = prices({ measured: { repo: 0.5 }, tasks: { t1: { projectId: "repo" } } });
    expect(p.reservedMemGB([["t1", 1_000_000]], 1_000_000)).toBeCloseTo(0.5, 6);
  });
});

describe("reservedMemGB: ogni turno in volo a prezzo della sua board", () => {
  const NOW = 1_000_000;
  /** The whole-life reservation: an instant earlier than any ramp. */
  const AT = NOW - 60_000;

  it("due turni leggeri e uno standard si sommano ciascuno al suo prezzo", () => {
    const p = prices({ tasks: { a: { projectId: "quiet" }, b: { projectId: "quiet" }, c: { projectId: "repo" } } });
    const reserved = p.reservedMemGB([["a", AT], ["b", AT], ["c", AT]], NOW);
    expect(reserved).toBeCloseTo(2 * NATIVE_NO_LOCAL_CHECK_RESERVATION_GB + 4, 6);
  });

  it("un turno leggero diventato pesante a metà volo si prenota al listino", () => {
    const p = prices({ tasks: { a: { projectId: "quiet", dispatchWeight: "heavy" }, b: { projectId: "quiet" } } });
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(4 + NATIVE_NO_LOCAL_CHECK_RESERVATION_GB, 6);
  });

  it("un turno la cui board non si legge più costa il prezzo caro", () => {
    const p = prices({ tasks: {} });
    expect(p.reservedMemGB([["orfano", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("nessun turno, nessuna prenotazione", () => {
    expect(prices().reservedMemGB([], NOW)).toBe(0);
  });
});

describe("reservedMemGB: la riserva scende per card, con la memoria del suo albero", () => {
  const NOW = 1_000_000;
  const AT = NOW - 60_000;
  const withTrees = (trees: Record<string, number>) => createCardPrices({
    peaks: () => [], isCliRuntime: () => false,
    board: () => ({ dispatchUseWorktree: true, reviewChecks: [] }),
    taskOf: () => ({ projectId: "repo" }),
    observedGB: (id) => trees[id] ?? null,
  });

  it("una card che ha già allocato parte del prezzo riserva solo il resto", () => {
    expect(withTrees({ a: 1.5 }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(2.5, 6);
  });

  it("l'eccesso di una card non cancella la riserva di quelle appena partite", () => {
    // a holds 14 GB over a 4 GB price; b and c have not allocated anything yet.
    expect(withTrees({ a: 14 }).reservedMemGB([["a", AT], ["b", AT], ["c", AT]], NOW)).toBeCloseTo(8, 6);
  });

  it("senza albero misurato la riserva resta piena", () => {
    expect(withTrees({}).reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(8, 6);
  });

  it("a reading that is not a usable number counts as no reading: full price", () => {
    for (const bad of [Number.NaN, -3, 0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(withTrees({ a: bad }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
    }
  });

  it("a reader that throws leaves the card at full price and does not break the others", () => {
    const p = createCardPrices({
      peaks: () => [], isCliRuntime: () => false,
      board: () => ({ dispatchUseWorktree: true, reviewChecks: [] }),
      taskOf: () => ({ projectId: "repo" }),
      observedGB: (id) => { if (id === "a") throw new Error("boom"); return 1; },
    });
    expect(p.reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(4 + 3, 6);
  });

  it("a card holding exactly its price, or more, reserves zero and never a negative amount", () => {
    expect(withTrees({ a: 4 }).reservedMemGB([["a", AT]], NOW)).toBe(0);
    expect(withTrees({ a: 9 }).reservedMemGB([["a", AT]], NOW)).toBe(0);
    expect(withTrees({ a: 9, b: 1 }).reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(3, 6);
  });

  it("a tiny reading still subtracts its own amount", () => {
    expect(withTrees({ a: 0.25 }).reservedMemGB([["a", AT]], NOW)).toBeCloseTo(3.75, 6);
  });

  it("an unknown card is reserved at the full standard price", () => {
    const p = createCardPrices({
      peaks: () => [], isCliRuntime: () => false,
      board: () => null,
      taskOf: () => { throw new Error("gone"); },
      observedGB: () => null,
    });
    expect(p.reservedMemGB([["ghost", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("without any reader every card keeps its full price", () => {
    const p = createCardPrices({
      peaks: () => [], isCliRuntime: () => false,
      board: () => ({ dispatchUseWorktree: true, reviewChecks: [] }),
      taskOf: () => ({ projectId: "repo" }),
    });
    expect(p.reservedMemGB([["a", AT]], NOW)).toBeCloseTo(4, 6);
  });

  it("the reading of one card is never credited to a card that has none", () => {
    expect(withTrees({ a: 3 }).reservedMemGB([["a", AT], ["b", AT]], NOW)).toBeCloseTo(1 + 4, 6);
  });
});

describe("priceFor senza board: il peso misurato sulla macchina al posto dei 4 GB del listino (MACHINE-36)", () => {
  it("senza misura di macchina (meno di cinque card) resta il listino da 4 GB", () => {
    expect(prices({ machine: null, peaks: [] }).priceFor(undefined)).toBe(4);
  });
  it("una card misurata a 1,8 GB prezza 1,8, non 4", () => {
    expect(prices({ machine: 1.8 }).priceFor(undefined)).toBeCloseTo(1.8, 6);
  });
  it("mai sotto l'agente e i suoi comandi: 1 GB nativo, il picco CLI con la CLI", () => {
    expect(prices({ machine: 0.5 }).priceFor(undefined)).toBe(1);
    expect(prices({ machine: 0.5, cli: true }).priceFor(undefined)).toBe(0.5);
  });
  it("finché non c'è misura, o è illeggibile, resta il listino", () => {
    expect(prices({ machine: null }).priceFor(undefined)).toBe(4);
    expect(prices({ machine: 0 }).priceFor(undefined)).toBe(4);
    expect(prices({ machine: Number.NaN }).priceFor(undefined)).toBe(4);
    expect(prices({ machine: Number.POSITIVE_INFINITY }).priceFor(undefined)).toBe(4);
    const broken = createCardPrices({
      peaks: () => [], isCliRuntime: () => false, board: () => undefined, taskOf: () => undefined,
      machineMeasured: () => { throw new Error("misura illeggibile"); },
    });
    expect(broken.priceFor(undefined)).toBe(4);
  });
  it("una card pesante senza board paga il listino anche con la macchina misurata", () => {
    expect(prices({ machine: 1.8 }).priceFor(undefined, "heavy")).toBe(4);
    expect(prices({ machine: 1.8 }).priceFor(null)).toBeCloseTo(1.8, 6);
  });
  it("una board standard senza misure non prende il peso della macchina: i suoi check girano qui", () => {
    expect(prices({ machine: 0.5 }).priceFor("repo")).toBe(4);
  });
});

describe("live measured weight: no fixed price once enough cards were weighed", () => {
  const board = { repo: { dispatchUseWorktree: true, reviewChecks: [] as ReviewCheck[] }, quiet: IN_PLACE_NO_CHECK };
  const measuredPrices = (peaks: number[], own: Record<string, number> = {}, cli = false, observed: Record<string, number> = {}) =>
    createCardPrices({
      peaks: () => [],
      isCliRuntime: () => cli,
      board: (id) => board[id as "repo" | "quiet"],
      taskOf: () => ({ projectId: "repo" }),
      measuredPeaks: () => peaks,
      ownPeakGB: (id) => own[id] ?? null,
      observedGB: (id) => observed[id] ?? null,
    });

  it("the price follows the measured peaks, under the old 4 GB list and above the agent floor", () => {
    const price = measuredPrices([1.2, 1.2, 1.3, 1.2, 1.2]).priceFor("repo");
    expect(price).toBeGreaterThan(1.19);
    expect(price).toBeLessThan(1.5);
  });

  it("above the old ceiling when the cards weigh more: no 6 GB cap", () => {
    expect(measuredPrices([9, 10, 11]).priceFor("repo")).toBeGreaterThan(9.5);
  });

  it("fewer than three measurements keep the list: one lucky reading opens nothing", () => {
    expect(measuredPrices([]).priceFor("repo")).toBe(4);
    expect(measuredPrices([0.05]).priceFor("repo")).toBe(4);
    expect(measuredPrices([0.05, 0.05]).priceFor("repo")).toBe(4);
    expect(measuredPrices([0.05, 0.05, 0.05]).priceFor("repo")).not.toBe(4);
  });

  it("never under the agent's own floor, native and cli", () => {
    expect(measuredPrices([0.05, 0.05, 0.05]).priceFor("repo")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
    expect(measuredPrices([0.05, 0.05, 0.05], {}, true).priceFor("repo")).toBe(CLI_AGENT_PEAK_GB);
  });

  it("a heavy card pays the highest measured peak, not the 90th percentile", () => {
    const peaks = [2, 2, 2, 2, 2, 2, 2, 2, 2, 8];
    expect(measuredPrices(peaks).priceFor("repo")).toBeLessThan(4);
    expect(measuredPrices(peaks).priceFor("repo", "heavy")).toBe(8);
  });

  it("a non-finite or non-positive measurement is ignored and does not count toward the minimum", () => {
    expect(measuredPrices([2, 2, 2, Number.NaN, -1, 0]).priceFor("repo")).toBe(2);
    expect(measuredPrices([2, 2, Number.NaN, 0, -3]).priceFor("repo")).toBe(4);
  });

  it("a light card keeps its class price whatever other cards measured", () => {
    expect(measuredPrices([5, 5, 5]).priceFor("quiet")).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
    expect(measuredPrices([5, 5, 5], {}, true).priceFor("quiet")).toBe(CLI_AGENT_PEAK_GB);
    expect(measuredPrices([5, 5, 5]).priceFor("quiet", "heavy")).toBe(5);
  });

  it("the reserve of a measured card is its own peak minus what its tree shows now", () => {
    const now = Date.now();
    const p = measuredPrices([0.2, 0.2, 0.2], { a: 1.5 }, false, { a: 0.5 });
    expect(p.reservedMemGB([["a", now]], now)).toBeCloseTo(1.0, 5);
    // A peak equal to the live reading leaves nothing to reserve; one lower never goes negative.
    expect(measuredPrices([], { a: 0.5 }, false, { a: 0.5 }).reservedMemGB([["a", now]], now)).toBe(0);
    expect(measuredPrices([], { a: 0.4 }, false, { a: 0.5 }).reservedMemGB([["a", now]], now)).toBe(0);
  });

  it("a card never measured is reserved at the candidate price", () => {
    const now = Date.now();
    expect(measuredPrices([2, 2, 2]).reservedMemGB([["b", now]], now)).toBeCloseTo(2, 5);
  });

  it("the gate: N fake cards under the real free memory admit, over it refuse", () => {
    const free = 14 - 6; // GB over the floor
    const admit = (peak: number) => Math.floor(free / measuredPrices([peak, peak, peak]).priceFor("repo"));
    expect(admit(1)).toBe(8);
    expect(admit(2)).toBe(4);
    expect(admit(9)).toBe(0);
  });

  it("the percentile is interpolated over the SORTED peaks, whatever order they arrive in", () => {
    // Sorted [1,2,3,4]: position 2.7, so 3 + 0.7 = 3.7.
    expect(measuredPrices([4, 1, 3, 2]).priceFor("repo")).toBeCloseTo(3.7, 5);
    expect(measuredPrices([11, 2, 3, 9, 1, 10, 4, 5, 6, 7]).priceFor("repo")).toBeCloseTo(10.1, 5);
    // Default string sort would put 10 before 9: the comparator is numeric.
    expect(measuredPrices([10, 9, 2]).priceFor("repo")).toBeCloseTo(9.8, 5);
  });

  it("an unusable own peak or live reading is ignored, never a negative reserve", () => {
    const now = Date.now();
    const base = [2, 2, 2];
    for (const bad of [Number.NaN, 0, -1]) {
      expect(measuredPrices(base, { a: bad }).reservedMemGB([["a", now]], now)).toBeCloseTo(2, 5);
    }
    // A live reading of zero or less, or not a number, discounts nothing.
    for (const bad of [Number.NaN, 0, -1]) {
      expect(measuredPrices(base, { a: 1.5 }, false, { a: bad }).reservedMemGB([["a", now]], now)).toBeCloseTo(1.5, 5);
    }
  });

  it("a probe that throws reads as unmeasured: the list, never a crash", () => {
    const p = createCardPrices({
      peaks: () => { throw new Error("x"); }, isCliRuntime: () => false, board: () => { throw new Error("x"); },
      taskOf: () => { throw new Error("x"); }, measuredPeaks: () => { throw new Error("x"); },
      ownPeakGB: () => { throw new Error("x"); }, observedGB: () => { throw new Error("x"); },
      measured: () => { throw new Error("x"); }, machineMeasured: () => { throw new Error("x"); },
    });
    expect(p.priceFor("repo")).toBe(4);
    expect(p.priceFor()).toBe(4);
    expect(p.reservedMemGB([["a", Date.now()]], Date.now())).toBe(4);
  });

  it("the board's measured weight and the machine's measured weight are used only when usable", () => {
    const mk = (measured: number | null, machine: number | null) => createCardPrices({
      peaks: () => [], isCliRuntime: () => false, board: () => board.repo, taskOf: () => ({ projectId: "repo" }),
      measured: () => measured, machineMeasured: () => machine,
    });
    expect(mk(0.8, null).priceFor("repo")).toBe(0.8);
    for (const bad of [0, -1, Number.NaN, null]) expect(mk(bad, null).priceFor("repo")).toBe(4);
    expect(mk(null, 2.2).priceFor()).toBe(2.2);
    expect(mk(null, 0.2).priceFor()).toBe(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB);
    for (const bad of [0, -1, Number.NaN]) expect(mk(null, bad).priceFor()).toBe(4);
    // A heavy card does not take the board's measured weight.
    expect(mk(0.8, null).priceFor("repo", "heavy")).toBe(4);
  });

  it("an unknown board prices dear; a throwing board lookup too", () => {
    const p = createCardPrices({ peaks: () => [], isCliRuntime: () => false, board: () => { throw new Error("x"); }, taskOf: () => ({ projectId: "repo" }) });
    expect(p.weightFor("repo")).toBe("standard");
    expect(p.weightFor(null)).toBe("standard");
  });

  it("a board with a measured weight of its own wins over the machine's 90th percentile", () => {
    const withBoard = (boardGB: number | null) => createCardPrices({
      peaks: () => [],
      isCliRuntime: () => false,
      board: (id) => board[id as "repo" | "quiet"],
      taskOf: () => ({ projectId: "repo" }),
      measured: () => boardGB,
      measuredPeaks: () => [1, 1, 1],
    });
    // Heavy board at 5 GB is not priced 1 GB; a 0.6 GB board is not priced at the list.
    expect(withBoard(5).priceFor("repo")).toBe(5);
    expect(withBoard(0.6).priceFor("repo")).toBe(0.6);
    // An unmeasured board takes the machine's figure, and with none the list stays.
    expect(withBoard(null).priceFor("repo")).toBe(Math.max(NATIVE_NO_LOCAL_CHECK_RESERVATION_GB, 1));
    expect(measuredPrices([]).priceFor("repo")).toBe(4);
  });
});
