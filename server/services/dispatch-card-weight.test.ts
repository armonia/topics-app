/**
 * THE MEASURED WEIGHT OF A CARD (`dispatch-card-weight.ts`).
 *
 *  1. the server tree with no local turn is the baseline, and a turn weighs
 *     what the tree grew over it, split across the turns in flight;
 *  2. a card keeps its highest reading, and its check peak when that is higher;
 *  3. a board prices from its measured cards only from the third one, over 72
 *     hours, and the price never goes under one CLI agent's peak;
 *  4. a turn never read, an unknown baseline or a broken reading is no vote.
 *
 * @covers KANBAN-75
 * @covers MACHINE-36
 */
import { describe, it, expect, spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEASURED_WEIGHT_FLOOR_GB, MEASURED_WEIGHT_KEPT, MEASURED_WEIGHT_MIN_CARDS, MEASURED_WEIGHT_WINDOW_MS,
  createCardWeightMeter, fileCardWeightStore,
} from "./dispatch-card-weight";
import { createCardLiveWeights } from "../lib/card-live-weight";
import { AGENT_COST_CEILING_MEM_GB } from "../../shared/board";

const B = "attilio";

function meter(checks: Record<string, number> = {}) {
  const clock = { t: Date.UTC(2026, 9, 27, 9, 0, 0) };
  const m = createCardWeightMeter({ now: () => clock.t, checkPeakGB: (id) => checks[id] ?? null });
  /** One card of `board` whose turn reads `tree` GB once, alone, then ends. */
  const card = (id: string, tree: number, board = B) => {
    m.sample(tree, [{ taskId: id, projectId: board }]);
    m.finish(id);
    clock.t += 60_000;
  };
  return { m, clock, card };
}

describe("il peso di una card è quanto l'albero del server cresce sopra la base", () => {
  it("tre card da mezzo giga sopra una base di 0,8 prezzano la board a 0,5", () => {
    const { m, card } = meter();
    m.sample(0.8, []);
    card("a", 1.3); card("b", 1.3);
    expect(m.measuredGB(B)).toBeNull(); // two cards are not a price yet
    card("c", 1.3);
    expect(m.measuredGB(B)).toBeCloseTo(0.5, 6);
  });

  it("due turni in volo si dividono la crescita", () => {
    const { m, clock } = meter();
    m.sample(1, []);
    for (const pair of [["a", "b"], ["c", "d"]]) {
      m.sample(2.2, pair.map((taskId) => ({ taskId, projectId: B })));
      pair.forEach((id) => m.finish(id));
      clock.t += 60_000;
    }
    expect(m.measuredGB(B)).toBeCloseTo(0.6, 6);
  });

  it("la card tiene la lettura più alta della sua vita", () => {
    const { m } = meter();
    m.sample(1, []);
    for (const id of ["a", "b", "c"]) {
      for (const tree of [1.2, 1.6, 1.3]) m.sample(tree, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeCloseTo(0.6, 6);
  });

  it("il picco dei check vale quando è più alto dell'albero, anche se arriva dopo il turno", () => {
    const checks: Record<string, number> = {};
    const { m, card } = meter(checks);
    m.sample(1, []);
    card("a", 1.5); card("b", 1.5); card("c", 1.5);
    expect(m.measuredGB(B)).toBeCloseTo(0.5, 6);
    checks.a = 4.3; checks.b = 4.3; // the checks ran after the turns ended
    expect(m.measuredGB(B)).toBeCloseTo(4.3, 6);
  });

  it("il prezzo misurato non scende sotto il picco di un agente CLI e non supera il soffitto del listino", () => {
    const { m, card } = meter();
    m.sample(1, []);
    card("a", 1.01); card("b", 1.01); card("c", 1.01);
    expect(m.measuredGB(B)).toBe(MEASURED_WEIGHT_FLOOR_GB);
    card("d", 20, "heavy-board"); card("e", 20, "heavy-board"); card("f", 20, "heavy-board");
    expect(m.measuredGB("heavy-board")).toBe(AGENT_COST_CEILING_MEM_GB);
  });
});

describe("cosa non è un voto", () => {
  it("senza una base non si misura niente: la prima lettura con un turno in volo non sa cosa sottrarre", () => {
    const { m, card } = meter();
    card("a", 1.5); card("b", 1.5); card("c", 1.5);
    expect(m.measuredGB(B)).toBeNull();
  });

  it("without a baseline the session's own measured peak still votes (a queue that is never idle)", () => {
    const peaks: Record<string, number> = { a: 0.6, b: 0.7, c: 0.8 };
    const m = createCardWeightMeter({ livePeakGB: (id) => peaks[id] ?? null });
    for (const id of ["a", "b", "c", "unread"]) {
      m.sample(3, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    // "unread" has no peak and no baseline: no vote, so the median stays that of a, b and c.
    expect(m.measuredGB(B)).toBeCloseTo(0.7, 6);
  });

  it("a later turn with no baseline keeps the tree reading the card already has", () => {
    const { m, clock } = meter();
    m.sample(1, []);
    for (const id of ["a", "b", "c"]) m.sample(3, [{ taskId: id, projectId: B }]);
    clock.t += 7 * 60 * 60_000; // the idle reading expired
    for (const id of ["a", "b", "c"]) {
      m.sample(5, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeCloseTo(2, 6);
  });

  it("una lettura assente o rotta non tocca né la base né le card", () => {
    const { m, card } = meter();
    m.sample(null, []);
    m.sample(Number.NaN, []);
    m.sample(0, []);
    card("a", 1.5);
    m.sample(1, []);
    m.sample(null, [{ taskId: "b", projectId: B }]);
    m.finish("b");
    card("c", 1.5); card("d", 1.5);
    expect(m.measuredGB(B)).toBeNull(); // only c and d voted
    card("e", 1.5);
    expect(m.measuredGB(B)).toBeCloseTo(0.5, 6);
  });

  it("le card di una board non votano sul prezzo di un'altra", () => {
    const { m, card } = meter();
    m.sample(1, []);
    card("a", 1.5, "altra"); card("b", 1.5, "altra"); card("c", 1.5, "altra");
    expect(m.measuredGB("altra")).toBeCloseTo(0.5, 6);
    expect(m.measuredGB(B)).toBeNull();
    expect(m.measuredGB(null)).toBeNull();
  });

  it("oltre 72 ore una card non vota più, e la board torna al suo prezzo", () => {
    const { m, clock, card } = meter();
    m.sample(1, []);
    card("a", 1.5); card("b", 1.5); card("c", 1.5);
    expect(m.measuredGB(B)).not.toBeNull();
    clock.t += MEASURED_WEIGHT_WINDOW_MS;
    expect(m.measuredGB(B)).toBeNull();
  });

  it("la board tiene le ultime card: il lavoro che cambia si vede", () => {
    const { m, card } = meter();
    m.sample(1, []);
    for (let i = 0; i < MEASURED_WEIGHT_KEPT; i++) card(`old${i}`, 3);
    expect(m.measuredGB(B)).toBeCloseTo(2, 6);
    for (let i = 0; i < Math.ceil(MEASURED_WEIGHT_KEPT / 2); i++) card(`new${i}`, 1.5);
    expect(m.measuredGB(B)).toBeCloseTo(0.5, 6);
    expect(MEASURED_WEIGHT_MIN_CARDS).toBe(3);
  });
});

describe("il peso della card su questa macchina, qualunque board (MACHINE-36)", () => {
  it("sotto cinque card, o con misure più vecchie di 24 ore, nessun prezzo: vale il listino", () => {
    const { m, card, clock } = meter();
    m.sample(0.8, []);
    card("a", 1.2, "x"); card("b", 1.4, "y"); card("c", 1.4, "z"); card("d", 1.3, "x");
    expect(m.machineMeasuredGB()).toBeNull(); // 4 samples
    card("e", 1.3, "y");
    expect(m.machineMeasuredGB()).not.toBeNull();
    clock.t += 25 * 60 * 60_000;
    expect(m.machineMeasuredGB()).toBeNull();
  });
  it("nove card da 0,5 e una da 6: il p90 sale sopra la mediana", () => {
    const { m, card } = meter();
    m.sample(1, []);
    for (let i = 0; i < 9; i++) card(`s${i}`, 1.5, `b${i % 3}`);
    card("big", 7, "b0");
    const gb = m.machineMeasuredGB()!;
    expect(gb).toBeGreaterThan(0.5 + 1e-9);
    expect(gb).toBeCloseTo(0.5 + 0.1 * 5.5, 6); // 0.9 * 9 = 8.1 between 0.5 and 6
  });
});

describe("the baseline, the window and the votes at their edges", () => {
  const HOUR = 60 * 60_000;

  it("the baseline is the median of the sorted idle readings, the mean of the two middle ones when even", () => {
    const a = meter();
    for (const g of [2, 0.5, 1]) a.m.sample(g, []);
    a.card("a", 2); a.card("b", 2); a.card("c", 2);
    // Sorted median 1: each card grew 1 GB. Unsorted the middle would be 0.5.
    expect(a.m.measuredGB(B)).toBeCloseTo(1, 6);

    const b = meter();
    for (const g of [0.5, 1.5]) b.m.sample(g, []);
    b.card("a", 1.9); b.card("b", 1.9); b.card("c", 1.9);
    expect(b.m.measuredGB(B)).toBeCloseTo(0.9, 6);
  });

  it("keeps only the last five idle readings", () => {
    const { m, card } = meter();
    for (const g of [0.4, 1, 2, 3, 4, 5]) m.sample(g, []);
    card("a", 6); card("b", 6); card("c", 6);
    // Last five: 1..5, median 3, so each card grew 3. Six readings would say 2.5, four 3.5.
    expect(m.measuredGB(B)).toBeCloseTo(3, 6);
  });

  it("an idle reading is good for six hours exactly, not a millisecond more", () => {
    const edge = meter();
    edge.m.sample(1, []);
    edge.clock.t += 6 * HOUR;
    for (const id of ["a", "b", "c"]) { edge.m.sample(2, [{ taskId: id, projectId: B }]); edge.m.finish(id); }
    expect(edge.m.measuredGB(B)).toBeCloseTo(1, 6);

    const past = meter();
    past.m.sample(1, []);
    past.clock.t += 6 * HOUR + 1;
    for (const id of ["a", "b", "c"]) { past.m.sample(2, [{ taskId: id, projectId: B }]); past.m.finish(id); }
    expect(past.m.measuredGB(B)).toBeNull();
  });

  it("a card finished exactly one window ago still votes", () => {
    const { m, clock, card } = meter();
    m.sample(0.5, []);
    const first = clock.t;
    card("a", 1.5); card("b", 1.5); card("c", 1.5);
    clock.t = first + MEASURED_WEIGHT_WINDOW_MS;
    expect(m.measuredGB(B)).toBeCloseTo(1, 6);
    clock.t += 1;
    expect(m.measuredGB(B)).toBeNull();
  });

  it("a turn that ends twice votes once, at its first end", () => {
    const { m, clock, card } = meter();
    m.sample(0.5, []);
    card("a", 1.5); card("b", 1.5); card("c", 1.5);
    clock.t += MEASURED_WEIGHT_WINDOW_MS + HOUR;
    expect(m.measuredGB(B)).toBeNull();
    for (const id of ["a", "b", "c"]) m.finish(id);
    expect(m.measuredGB(B)).toBeNull();
  });

  it("the same card running twice counts as one card", () => {
    const { m, card } = meter();
    m.sample(0.5, []);
    card("a", 1.5); card("a", 1.5); card("b", 1.5);
    expect(m.measuredGB(B)).toBeNull();
  });

  it("a card with no project never makes a price", () => {
    const { m, card } = meter();
    m.sample(0.5, []);
    card("a", 1.5, ""); card("b", 1.5, ""); card("c", 1.5, "");
    expect(m.measuredGB("")).toBeNull();
    expect(m.measuredGB(undefined)).toBeNull();
    expect(m.measuredGB(null)).toBeNull();
  });

  it("a board keeps its nine newest cards: a change of work shows", () => {
    const { m, card } = meter();
    m.sample(0.5, []);
    for (const id of ["h1", "h2", "h3", "h4", "h5"]) card(id, 5.5);
    for (const id of ["l1", "l2", "l3", "l4", "l5"]) card(id, 1.5);
    // Last nine: four heavy and five light, median 1. All ten would say 3.
    expect(m.measuredGB(B)).toBeCloseTo(1, 6);
  });

  it("a reading that is not a finite number is no weight", () => {
    const clock = { t: Date.UTC(2026, 9, 27, 9, 0, 0) };
    const m = createCardWeightMeter({ now: () => clock.t, checkPeakGB: () => Number.NaN, livePeakGB: () => Number.NaN });
    m.sample(0.5, []);
    for (const id of ["a", "b", "c"]) {
      m.sample(1.5, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeCloseTo(1, 6);
  });

  it("the machine weight is the interpolated 90th percentile of the sorted votes across boards", () => {
    const { m, card } = meter();
    m.sample(0, []);
    m.sample(0.01, []);
    // Votes (tree minus baseline 0.005 is moot: use big readings), unsorted on purpose.
    const trees = [3, 1, 2, 5, 4];
    trees.forEach((t, i) => card(`c${i}`, t + 0.01, i % 2 ? "x" : "y"));
    expect(m.machineMeasuredGB()).toBeCloseTo(4.6, 2);
  });
});

describe("the votes survive a server restart (MACHINE-36)", () => {
  it("a new meter on the same file prices the board at once, check peaks included", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-weights-"));
    try {
      const store = fileCardWeightStore(join(dir, "card-weights.json"));
      const peaks: Record<string, number> = {};
      const before = createCardWeightMeter({ store, checkPeakGB: (id) => peaks[id] ?? null });
      before.sample(0.8, []);
      for (const id of ["a", "b", "c"]) {
        before.sample(1.8, [{ taskId: id, projectId: B }]);
        before.finish(id);
      }
      // The checks run after the turn ended.
      Object.assign(peaks, { b: 3, c: 3 });
      expect(before.measuredGB(B)).toBe(3);
      expect(createCardWeightMeter({ store }).measuredGB(B)).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a corrupt file reads as nothing measured", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-weights-"));
    try {
      const path = join(dir, "card-weights.json");
      writeFileSync(path, "{broken");
      expect(createCardWeightMeter({ store: fileCardWeightStore(path) }).measuredGB(B)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the saved ledger at its edges (MACHINE-36)", () => {
  const at = Date.now();
  const vote = (taskId: string, gb: number, when = at) => ({ taskId, gb, at: when });
  const memory = (text: string | null) => {
    const saved: string[] = [];
    return { saved, store: { load: () => text, save: (next: string) => { saved.push(next); } } };
  };

  it("saves into a folder that does not exist yet: nothing else creates <app data>/data", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-weights-"));
    try {
      const store = fileCardWeightStore(join(dir, "data", "card-weights.json"));
      store.save('{"a":[]}');
      expect(store.load()).toBe('{"a":[]}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a refused save is said in the log, and the votes still price from memory", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const m = createCardWeightMeter({ store: { load: () => null, save: () => { throw new Error("ENOSPC"); } } });
      m.sample(0.8, []);
      for (const id of ["a", "b", "c"]) {
        m.sample(1.8, [{ taskId: id, projectId: B }]);
        m.finish(id);
      }
      expect(m.measuredGB(B)).toBe(1);
      expect(warn.mock.calls[0]![0]).toBe("[card-weight] votes not saved");
    } finally {
      warn.mockRestore();
    }
  });

  it("a missing file loads as null, and the text comes back as written", () => {
    const dir = mkdtempSync(join(tmpdir(), "card-weights-"));
    try {
      const store = fileCardWeightStore(join(dir, "card-weights.json"));
      expect(store.load()).toBeNull();
      store.save('{"à":[]}');
      expect(store.load()).toBe('{"à":[]}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a malformed entry is no vote, and the others still count", () => {
    const bad = [
      null,
      { gb: 9, at },
      { taskId: 7, gb: 9, at },
      { taskId: "no-gb", at },
      { taskId: "text-gb", gb: "9", at },
      { taskId: "negative", gb: -1, at },
      { taskId: "no-at", gb: 9 },
    ];
    for (const entry of bad) {
      const { store } = memory(JSON.stringify({ [B]: [vote("a", 2), vote("b", 2), entry] }));
      expect(createCardWeightMeter({ store }).measuredGB(B)).toBeNull();
      const full = memory(JSON.stringify({ [B]: [vote("a", 2), vote("b", 2), vote("c", 2), entry] }));
      expect(createCardWeightMeter({ store: full.store }).measuredGB(B)).toBe(2);
    }
  });

  it("a vote of zero is a vote, priced at the floor", () => {
    const { store } = memory(JSON.stringify({ [B]: [vote("a", 0), vote("b", 0), vote("c", 0)] }));
    expect(createCardWeightMeter({ store }).measuredGB(B)).toBe(MEASURED_WEIGHT_FLOOR_GB);
  });

  it("a longer saved list keeps only the newest votes", () => {
    const list = [
      ...Array.from({ length: MEASURED_WEIGHT_KEPT }, (_, i) => vote(`old${i}`, 6)),
      ...Array.from({ length: MEASURED_WEIGHT_KEPT }, (_, i) => vote(`new${i}`, 2)),
    ];
    const { store } = memory(JSON.stringify({ [B]: list }));
    expect(createCardWeightMeter({ store }).measuredGB(B)).toBe(2);
  });

  it("writes only when a vote changes: a turn ending, or a higher check peak", () => {
    const { saved, store } = memory(JSON.stringify({ [B]: [vote("a", 2), vote("b", 2), vote("c", 2)] }));
    const peaks: Record<string, number> = {};
    const m = createCardWeightMeter({ store, checkPeakGB: (id) => peaks[id] ?? null });
    for (const same of [Number.NaN, Number.POSITIVE_INFINITY, 2, 1]) {
      Object.assign(peaks, { a: same });
      expect(m.measuredGB(B)).toBe(2);
    }
    expect(saved.length).toBe(0);
    Object.assign(peaks, { a: 3, b: 3 });
    expect(m.measuredGB(B)).toBe(3);
    expect(saved.length).toBe(1);
    m.measuredGB(B);
    expect(saved.length).toBe(1);
    m.sample(0.8, []);
    m.sample(1.8, [{ taskId: "d", projectId: B }]);
    m.finish("d");
    expect(saved.length).toBe(2);
    expect(JSON.parse(saved[1]!)[B].map((c: { taskId: string }) => c.taskId)).toEqual(["a", "b", "c", "d"]);
  });

  it("a disk that refuses the write leaves the price in memory", () => {
    const m = createCardWeightMeter({ store: { load: () => null, save: () => { throw new Error("disk full"); } } });
    m.sample(0.8, []);
    for (const id of ["a", "b", "c"]) {
      m.sample(2.8, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeCloseTo(2);
  });
});

describe("a turn with no idle baseline (MACHINE-36)", () => {
  it("never lowers a vote already saved", () => {
    const vote = (taskId: string) => ({ taskId, gb: 6, at: Date.now() });
    const store = { load: () => JSON.stringify({ [B]: ["a", "b", "c"].map(vote) }), save: () => {} };
    const m = createCardWeightMeter({ store, livePeakGB: () => 0.5 });
    for (const id of ["a", "b", "c"]) {
      m.sample(1.5, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBe(6);
  });

  it("takes a session peak only from its third reading", () => {
    const live = createCardLiveWeights({ diskBytes: () => null });
    const read = (id: string) => live.record([{ taskId: id, memMB: 307, cpuPct: null, pids: [] }]);
    const m = createCardWeightMeter({
      livePeakGB: (id, min) => { const mb = live.lastPeakMB(id, min); return mb === null ? null : mb / 1024; },
    });
    const turn = () => {
      for (const id of ["a", "b", "c"]) {
        read(id);
        m.sample(1.5, [{ taskId: id, projectId: B }]);
        m.finish(id);
      }
    };
    turn();
    turn();
    expect(m.measuredGB(B)).toBeNull(); // the list price holds
    turn();
    expect(m.measuredGB(B)).toBe(MEASURED_WEIGHT_FLOOR_GB);
  });
});

describe("which saved vote a turn may replace (MACHINE-36)", () => {
  const saved = (gbs: number[]) => {
    const at = Date.now();
    const text = JSON.stringify({ [B]: gbs.map((gb, i) => ({ taskId: "abc"[i], gb, at })) });
    return { load: () => text, save: () => {} };
  };

  it("with a baseline the new reading replaces it, lower included", () => {
    const m = createCardWeightMeter({ store: saved([6, 6, 6]) });
    m.sample(0.8, []);
    for (const id of ["a", "b", "c"]) {
      m.sample(1.8, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeCloseTo(1, 6);
  });

  it("without a baseline the card keeps its own vote, not another card's", () => {
    const m = createCardWeightMeter({ store: saved([2, 3, 6]), livePeakGB: () => 0.5 });
    m.sample(1.5, [{ taskId: "c", projectId: B }]);
    m.finish("c");
    expect(m.measuredGB(B)).toBe(3);
  });

  it("a session peak of zero is not a reading", () => {
    const m = createCardWeightMeter({ livePeakGB: () => 0 });
    for (const id of ["a", "b", "c"]) {
      m.sample(1.5, [{ taskId: id, projectId: B }]);
      m.finish(id);
    }
    expect(m.measuredGB(B)).toBeNull();
  });
});
