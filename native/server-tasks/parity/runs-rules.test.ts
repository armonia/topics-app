/**
 * Titles, intake, the model catalog and Automatic: Rust held to what Bun answered
 * on the same inputs, errors included (recorded in `runs-rules.cases.json`).
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { recordedCases } from "../../recorded";
import { startRust, type Outcome } from "./harness";

const cases = recordedCases(import.meta.path);
/** A case key: the question and a digest of its inputs. */
const keyOf = (fn: string, input: unknown) => `${fn} ${new Bun.CryptoHasher("sha1").update(JSON.stringify(input)).digest("hex").slice(0, 12)}`;

let rust: ReturnType<typeof startRust>;
beforeAll(() => {
  rust = startRust();
});
afterAll(() => rust?.stop());

async function same(fn: string, args: Record<string, unknown>, answers: Record<string, unknown> = {}) {
  const bun = cases.take<Outcome>(keyOf(fn, [args, answers]));
  const r = await rust.ask({ fn: `runs.${fn}`, args, answers });
  const calls = r.calls ?? [];
  delete r.calls;
  expect(r, `${fn} ${JSON.stringify(args)}`).toEqual(bun);
  return { bun, calls };
}

test("a model's answer reduced to a title", async () => {
  const raws = [
    "", "   ", "Cronologia delle tab nella sidebar", "Titolo: Cronologia delle tab.", "title - Tab history menu", "TITOLO \u2014 Menu laterale nuovo",
    "\n\n«Menu nella sidebar»\nseconda riga", '{"title": "Cronologia tab"}', '{"titolo":"Cronologia delle tab"}', '{"x":1}', "{rotto", '{"title":5,"titolo":"Cronologia delle tab"}',
    "## Cronologia delle tab", "**Cronologia** delle *tab* e `menu`", "a*b* non è corsivo qui", "* spazio * resta così", "*uno* e *due* ancora", "**x** ***y*** misto lungo", "Titolo `spaiato resta",
    "Error: CLI exited with code 1", "corto", "x".repeat(91), "x".repeat(90), "Ecco il titolo. Poi altro testo", "Versione 1.2 del formato", "…cronologia delle tab…", "Uno due\u00a0tre quattro\ufeff",
  ];
  for (const raw of raws) await same("title.clean", { raw }, {});
  const long = "Potremmo fare una roba molto figa per poter assicurarci che il nostro browser…";
  const description = `${long} con la cronologia delle tab e il menu nella sidebar, omologati.`;
  for (const [text, desc, answer] of [
    ["", "d", "Cronologia tab"], ["Titolo corto", description, "Cronologia tab"], [long, null, "Cronologia tab"], [long, "breve", "Cronologia tab"],
    [long, description, "Cronologia delle tab"], [long, description, null], ["x".repeat(61), "y".repeat(3000), "Cronologia delle tab"],
  ] as const) {
    const { calls } = await same("title.better", { provider: "p", text, description: desc }, answer === null ? {} : { complete: answer });
    for (const c of calls as Array<{ complete: { prompt: string; purpose: string } }>) {
      expect(c.complete.purpose).toBe("card-title");
      expect(c.complete.prompt).toBe(cases.take<string>(keyOf("title prompt", [text, desc])));
    }
  }
});

test("where does this text go", async () => {
  const card = (id: string, text: string, status = "todo", updatedAt = "2026-01-01", description: string | null = null) => ({ id, text, status, updatedAt, description });
  const candidates = [
    card("a", "Cronologia delle tab del browser"), card("b", "Cronologia tab nel menu sidebar", "in_progress", "2026-02-01"),
    card("c", "Esportazione città e perché in CSV", "review", "2026-03-01", "formato separatore"), card("d", "Cronologia delle tab del browser", "done"),
    card("e", "Cronologia delle tab del browser", "backlog", "2026-01-01"),
  ];
  for (const raw of ["", "Città, PERCHÉ e già: Zürich ﬁle İstanbul 123", "the and for", "a_b-c.def 😀 naïve"]) await same("intake.tokenize", { raw }, {});
  for (const [text, description, excludeTaskId] of [
    ["", null, null], ["niente in comune qui", null, null], ["cronologia tab browser", null, null], ["cronologia tab browser", null, "a"],
    ["cronologia menu sidebar", "tab", null], ["esportazione CSV delle citta", "con separatore", null], ["cronologia", null, null],
  ] as const) {
    await same("intake.propose", { text, description, excludeTaskId, candidates }, {});
  }
  await same("intake.propose", { text: "cronologia tab", candidates: [] }, {});
  for (const kind of ["chain", "subtask"] as const) await same("intake.notes", { kind, newTaskText: "n", targetText: "t", reason: "r" }, {});
});

const entry = (name: string, models: string[], extra: object = {}) => ({ name, models, status: "ready", requirements: [], ...extra });
const CLAUDE = ["claude-opus-5-6", "claude-opus-5", "claude-sonnet-5-6", "claude-haiku-4-5-20251001", "claude-fable-5-2", "claude-sonnet-4-6"];
const snapshots = [
  null,
  { providers: [] },
  { providers: [entry("claude-code", CLAUDE), entry("codex", ["gpt-6", "o9"])], defaultProvider: "claude-code" },
  { providers: [entry("topics", CLAUDE), entry("claude-code", CLAUDE), entry("codex", ["gpt-6"])], defaultProvider: "codex" },
  { providers: [entry("topics", CLAUDE), entry("claude-code", CLAUDE, { status: "loading" })] },
  { providers: [entry("topics", CLAUDE, { status: "loading" }), entry("claude-code", CLAUDE)] },
  { providers: [entry("claude-code", [], { status: "error", label: "Claude Code" }), entry("codex", [], { status: "loading" }), entry("jcode", ["free-auto", "claude-opus-5-6", "x"])] },
  { providers: [entry("codex", [], { label: "Codex CLI" }), entry("muse", [])], defaultProvider: "codex" },
  { providers: [entry("topics", ["claude-opus-5-6"]), entry("claude-code", ["claude-opus-5-6", "claude-haiku-4-5"]), entry("gemini", ["g"])] },
];
const VALUES: unknown[] = [null, "", "auto", " opus ", "codex", "muse:auto", "codex:o9", "codex:claude-sonnet-4-6[1m]", "gpt-6", "gpt-1", "claude-opus-5-6", "claude-opus-5", "claude-sonnet-4-6", "CLAUDE-SONNET-4-6-20250101", "claude-code:claude-haiku-4-5-20251001", "topics:claude-opus-5-6", "nobody", 7, true];

test("is the model of a card still current", async () => {
  for (const snapshot of snapshots) {
    for (const value of VALUES) {
      await same("catalog.isCurrent", { value, snapshot }, {});
      await same("catalog.isStaleChange", { next: value, current: "opus", snapshot }, {});
      await same("catalog.isStaleMirrored", { value, taskModels: ["gpt-1"], snapshot }, {});
    }
    await same("catalog.staleError", { value: " claude-x ", snapshot }, {});
    await same("catalog.staleError", { value: 5, snapshot }, {});
  }
  await same("catalog.isStaleChange", { current: null, snapshot: null }, {});
});

const codex = [
  { slug: "gpt-6", description: "Fast affordable model.", defaultEffort: "low", efforts: ["low", "medium"] },
  { slug: "o9", description: "Balanced everyday model.", defaultEffort: null, efforts: ["ultra", "high"] },
];

test("Automatic: candidates, runtime, pick and fallback", async () => {
  const answers = (snapshot: unknown, complete?: string, extra: object = {}) => ({ snapshot, codex, ...(complete === undefined ? {} : { complete }), ...extra });
  const verdicts = [
    undefined, "garbage", "null", '{"model":"claude-opus-5-6","effort":"high","weight":"heavy"}', '```json\n{"provider":"codex","model":"gpt-6","effort":"low","weight":"light"}\n```',
    '{"provider":"topics","model":"claude-opus-5-6","effort":"medium","weight":"light"}', '{"model":"claude-opus-5-6","effort":"ultra","weight":"heavy"}', '{"model":"claude-sonnet-5-6","effort":"low","weight":"big"}',
  ];
  const task = { text: `Fix "quotes" and città ${"x".repeat(500)}`, description: "d\n".repeat(30) };
  let asked = 0;
  for (const snapshot of snapshots.slice(1)) {
    await same("auto.models", {}, answers(snapshot));
    for (const model of ["claude-opus-5-6", "claude-haiku-4-5", "o9", "zzz", ""]) {
      for (const provider of ["claude-code", "codex", "topics", "gemini"]) {
        await same("auto.provider", { provider, model }, answers(snapshot));
        await same("auto.pinnedMissing", { provider, model, snapshot }, {});
      }
      for (const topicsRouting of [false, true]) {
        await same("auto.resolveProvider", { model: model || null, topicsRouting }, answers(snapshot));
      }
    }
    await same("auto.available", {}, answers(snapshot));
    for (const verdict of verdicts) {
      for (const [selection, topicsRouting, effort, avoidProvider] of [
        [undefined, false, undefined, undefined], [undefined, true, "high", undefined], ["codex", true, "auto", undefined], ["claude-code", false, "max", undefined],
        ["topics", true, undefined, undefined], [undefined, false, undefined, "claude-code"],
      ] as const) {
        const { calls, bun } = await same(
          "auto.pick",
          { ...task, selection, topicsRouting, effort, avoidProvider },
          answers(snapshot, verdict),
        );
        /** The requests Bun sent to the model for this pick. */
        const seen = cases.take<unknown[]>(keyOf("auto.pick requests", [snapshot, verdict, selection, topicsRouting, effort, avoidProvider]));
        // With no provider Rust still records the request it could not send.
        if (verdict !== undefined && bun.ok) expect(calls).toEqual(seen as never);
        asked += seen.length;
      }
    }
    const r = await rust.ask({ fn: "runs.auto.classifyLocal", args: { text: "t" }, answers: answers(snapshot, undefined, { verdict: true }) });
    /** Whether Bun asked a judge for local files, and with which model. */
    const local = cases.take<{ answered: boolean; judged: { model: string; effort: string | null } | null }>(keyOf("auto.classifyLocal", snapshot));
    const calls = (r.calls ?? []) as Array<{ verdict: { model: string; effort: string | null } }>;
    expect(calls.length > 0).toBe(local.answered);
    if (local.judged) expect({ model: calls[0]!.verdict.model, effort: calls[0]!.verdict.effort }).toEqual(local.judged);
  }
  expect(asked).toBeGreaterThan(20);
}, 60_000);
