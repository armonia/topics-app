/**
 * Titles, intake, the model catalog and Automatic: Bun against Rust on the same
 * inputs, errors included.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ripulisci, titoloMigliore } from "../../../server/services/task-title";
import { linkNotes, proposeLink, tokenize } from "../../../server/services/task-intake";
import { isStaleMirroredModel, isStaleModelChange, staleTaskModelError, taskModelIsCurrent } from "../../../server/services/task-model-catalog";
import { automaticDispatchHooks, automaticTaskModels, automaticTaskProvider, pinnedModelMissing } from "../../../server/services/task-auto-model";
import { startRust, type Outcome } from "./harness";

let rust: ReturnType<typeof startRust>;
beforeAll(() => {
  rust = startRust();
});
afterAll(() => rust?.stop());

const settle = async (run: () => unknown): Promise<Outcome> => {
  try {
    return { ok: JSON.parse(JSON.stringify((await run()) ?? null)) };
  } catch (error) {
    const e = error as { code?: string; message: string };
    return { err: { code: e.code ?? "internal", message: e.message } };
  }
};

async function same(fn: string, args: Record<string, unknown>, run: () => unknown, answers: Record<string, unknown> = {}) {
  const bun = await settle(run);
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
  for (const raw of raws) await same("title.clean", { raw }, () => ripulisci(raw));
  const provider = (content: string | null) => ({ complete: async () => { if (content === null) throw new Error("no"); return { content }; } }) as never;
  const long = "Potremmo fare una roba molto figa per poter assicurarci che il nostro browser…";
  const description = `${long} con la cronologia delle tab e il menu nella sidebar, omologati.`;
  for (const [text, desc, answer] of [
    ["", "d", "Cronologia tab"], ["Titolo corto", description, "Cronologia tab"], [long, null, "Cronologia tab"], [long, "breve", "Cronologia tab"],
    [long, description, "Cronologia delle tab"], [long, description, null], ["x".repeat(61), "y".repeat(3000), "Cronologia delle tab"],
  ] as const) {
    const { calls } = await same("title.better", { provider: "p", text, description: desc }, () => titoloMigliore(provider(answer), { text, description: desc }), answer === null ? {} : { complete: answer });
    for (const c of calls as Array<{ complete: { prompt: string; purpose: string } }>) {
      expect(c.complete.purpose).toBe("card-title");
      let seen = "";
      await titoloMigliore({ complete: async (m: Array<{ content: string }>) => { seen = m[0]!.content; return { content: "" }; } } as never, { text, description: desc });
      expect(c.complete.prompt).toBe(seen);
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
  for (const raw of ["", "Città, PERCHÉ e già: Zürich ﬁle İstanbul 123", "the and for", "a_b-c.def 😀 naïve"]) await same("intake.tokenize", { raw }, () => tokenize(raw));
  for (const [text, description, excludeTaskId] of [
    ["", null, null], ["niente in comune qui", null, null], ["cronologia tab browser", null, null], ["cronologia tab browser", null, "a"],
    ["cronologia menu sidebar", "tab", null], ["esportazione CSV delle citta", "con separatore", null], ["cronologia", null, null],
  ] as const) {
    await same("intake.propose", { text, description, excludeTaskId, candidates }, () => proposeLink({ text, description, excludeTaskId, candidates: candidates as never }));
  }
  await same("intake.propose", { text: "cronologia tab", candidates: [] }, () => proposeLink({ text: "cronologia tab", candidates: [] }));
  for (const kind of ["chain", "subtask"] as const) await same("intake.notes", { kind, newTaskText: "n", targetText: "t", reason: "r" }, () => linkNotes({ kind, newTaskText: "n", targetText: "t", reason: "r" }));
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
      await same("catalog.isCurrent", { value, snapshot }, () => taskModelIsCurrent(value, snapshot as never));
      await same("catalog.isStaleChange", { next: value, current: "opus", snapshot }, () => isStaleModelChange(value, () => "opus", { taskModelSnapshot: () => snapshot as never }));
      await same("catalog.isStaleMirrored", { value, taskModels: ["gpt-1"], snapshot }, () => isStaleMirroredModel(value, { taskModels: () => ["gpt-1"], taskModelSnapshot: () => snapshot as never }, () => null));
    }
    await same("catalog.staleError", { value: " claude-x ", snapshot }, () => staleTaskModelError(" claude-x ", snapshot as never));
    await same("catalog.staleError", { value: 5, snapshot }, () => staleTaskModelError(5, snapshot as never));
  }
  await same("catalog.isStaleChange", { current: null, snapshot: null }, () => isStaleModelChange(undefined, () => null));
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
    await same("auto.models", {}, () => automaticTaskModels(snapshot as never, codex), answers(snapshot));
    for (const model of ["claude-opus-5-6", "claude-haiku-4-5", "o9", "zzz", ""]) {
      for (const provider of ["claude-code", "codex", "topics", "gemini"]) {
        await same("auto.provider", { provider, model }, () => automaticTaskProvider(provider, model, snapshot as never), answers(snapshot));
        await same("auto.pinnedMissing", { provider, model, snapshot }, () => pinnedModelMissing(provider, model, snapshot as never));
      }
      for (const topicsRouting of [false, true]) {
        await same("auto.resolveProvider", { model: model || null, topicsRouting }, () => automaticDispatchHooks({ snapshot: () => snapshot as never, getProvider: () => undefined }).resolveTaskProvider(model || null, topicsRouting), answers(snapshot));
      }
    }
    const hooks = (complete: string | undefined, seen: unknown[]) => automaticDispatchHooks({
      snapshot: () => snapshot as never,
      codexModels: () => codex,
      getProvider: (name: string) => (complete === undefined ? undefined : ({
        connected: true,
        complete: async (m: Array<{ content: string }>, o: Record<string, unknown>) => {
          seen.push({ complete: { provider: name, model: o.model, prompt: m[0]!.content, effort: o.reasoningEffort ?? null, purpose: o.purpose, timeoutMs: o.timeoutMs ?? null, isolated: !!o.isolated } });
          return { content: complete };
        },
      }) as never),
    });
    await same("auto.available", {}, () => hooks(undefined, []).automaticModelAvailable(), answers(snapshot));
    for (const verdict of verdicts) {
      for (const [selection, topicsRouting, effort, avoidProvider] of [
        [undefined, false, undefined, undefined], [undefined, true, "high", undefined], ["codex", true, "auto", undefined], ["claude-code", false, "max", undefined],
        ["topics", true, undefined, undefined], [undefined, false, undefined, "claude-code"],
      ] as const) {
        const seen: unknown[] = [];
        const { calls, bun } = await same(
          "auto.pick",
          { ...task, selection, topicsRouting, effort, avoidProvider },
          () => hooks(verdict, seen).pickAutoModel(task, selection, { effort, topicsRouting, avoidProvider }),
          answers(snapshot, verdict),
        );
        // With no provider Rust still records the request it could not send.
        if (verdict !== undefined && bun.ok) expect(calls).toEqual(seen as never);
        asked += seen.length;
      }
    }
    const judged: Array<{ model?: unknown; reasoningEffort?: unknown }> = [];
    let answered = false;
    const r = await rust.ask({ fn: "runs.auto.classifyLocal", args: { text: "t" }, answers: answers(snapshot, undefined, { verdict: true }) });
    await automaticDispatchHooks({
      snapshot: () => snapshot as never,
      codexModels: () => codex,
      getProvider: () => ({ connected: true, complete: async (_m: unknown, o: { model?: string }) => { judged.push(o); answered = true; return { content: "yes" }; } }) as never,
    }).classifyLocalFiles({ text: "t" });
    const calls = (r.calls ?? []) as Array<{ verdict: { model: string; effort: string | null } }>;
    expect(calls.length > 0).toBe(answered);
    if (judged[0]) expect({ model: calls[0]!.verdict.model, effort: calls[0]!.verdict.effort }).toEqual({ model: judged[0].model as string, effort: (judged[0].reasoningEffort ?? null) as string | null });
  }
  expect(asked).toBeGreaterThan(20);
}, 60_000);
