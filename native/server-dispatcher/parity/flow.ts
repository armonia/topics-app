/**
 * One scenario on the Rust engine with the fake ports (`src/bin/parity/flow.rs`),
 * held to what Bun's dispatcher parts did on fake deps that read the same
 * `script`: every write and side effect in order, plus the final cards, comments
 * and attempts (`../parity.cases.json`).
 */
import { expect } from "bun:test";
import { isDeliverySheetPath } from "../../../shared/media-kind";
import { taskModelSelection } from "../../../shared/task-coding-models";
import { formatFanoutComment } from "../../../shared/task-attempt";
import type { Driver } from "../driver";
import { cases } from "./cases";

type Row = Record<string, any>;

export interface Scenario {
  name: string;
  cards: Array<{ id: string; projectId?: string; extra?: Row }>;
  comments?: Record<string, Row[]>;
  attempts?: Row[];
  moves?: Record<string, Row>;
  settings?: Row;
  script?: Row;
  holds?: Record<string, Row>;
  planUsage?: Row;
  steps: Row[];
  /** Extra normalization of the output, for what a fake cannot reproduce. */
  strip?: (out: Row) => void;
}

/** Ends a scenario may produce, with what Bun's functions said about them (in the order of the calls). */
export function endsTable(_ends: Array<Row>): Row {
  return cases.take("ends");
}

/** What `classifyTurnError(message)` said of the messages a scripted turn throws. */
export const classified = (..._messages: string[]): Row => cases.take("classified");

/** Far-future instants: their labels do not depend on when the test runs. */
export const FAR = Date.UTC(2096, 0, 10, 12, 0, 0);
export const labels = (...instants: number[]): Row => {
  const said = cases.take<string[]>("labels");
  return Object.fromEntries(instants.map((t, i) => [String(t), said[i]]));
};

const BASE_SETTINGS = {
  autoDispatch: true, useWorktree: true, dispatchRetryCap: 2, dispatchRetryBackoffS: 60,
  dispatchTimeoutMin: 20, dispatchIdleMin: 10, dispatchEffort: "medium", dispatchMcp: "full",
  dispatchModel: null, dispatchFanOut: 1, nightMode: false, reviewChecks: [] as unknown[], kickoffRules: "",
};

export const LAUNCH_SETTINGS = { useWorktree: true, timeoutMin: 20, idleMin: 10, effort: "medium", mcp: "full" };

/** What `commentAsksHuman` says of every comment the scenario holds. */
const asked = (s: Scenario): Row =>
  Object.fromEntries(Object.values(s.comments ?? {}).flat().map((c) => [c.content, cases.take(`asks: ${c.content}`)]));

const sheets = (s: Scenario): Row =>
  Object.fromEntries(s.cards.flatMap((c) => (c.extra?.previewImage ? [[String(c.extra.previewImage).trim(), isDeliverySheetPath(c.extra.previewImage)]] : [])));

/** `taskModelSelection` of every model string the scenario can hand the engine. */
function selections(s: Scenario): Row {
  const models = [
    "", ...s.cards.map((c) => c.extra?.model), s.settings?.dispatchModel, s.script?.pick?.model,
    ...s.steps.map((p) => p.settings?.model), ...Object.values((s.script?.topicModels ?? {}) as Record<string, Row>).map((m) => m.model),
  ].filter((m): m is string => typeof m === "string");
  return Object.fromEntries(models.map((m) => [m, taskModelSelection(m || undefined)]));
}

const ISO = /^20[2-9]\d-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
/** Instants and durations of this run, the two things no run repeats. */
function normalize(value: any, key: string, started: number): any {
  if (typeof value === "number") {
    if (value > 1.6e12 && value < 3e12) return `+${Math.round((value - started) / 10_000) * 10}s`;
    if (key === "agentMs" || key === "addMs") return value < 5000 ? "a moment" : Math.round(value / 1000) * 1000;
    return value;
  }
  if (typeof value === "string") return ISO.test(value) && value !== "2026-01-01T00:00:00.000Z" ? "an instant" : value;
  if (Array.isArray(value)) return value.map((v) => normalize(v, key, started));
  if (value && typeof value === "object") {
    const out: Row = {};
    for (const [k, v] of Object.entries(value)) {
      // A retry frame's base is the turn time just booked: a duration, not a given.
      if (k === "baseMs" && "retry" in value && (v as number) < 5000) { out[k] = "a moment"; continue; }
      if (k === "updatedAt" || k === "inProgressAt" || k === "dispatchQueue") continue;
      out[k] = normalize(v, k, started);
    }
    return out;
  }
  return value;
}

/** The kickoff body has its own parity; what a launch puts around it is compared here. */
function settleTexts(out: Row, s: Scenario): Row {
  for (const call of out.calls) {
    if (call[0] === "runTurn") {
      const content: string = call[1][1];
      const at = content.search(/You are (the exclusive owner of task|ATTEMPT \d)/);
      // A resume envelope (its own parity too): only which messages it carries.
      const said = s.steps.flatMap((p) => (p.messages ?? []).map((m: Row) => m.text)).filter((t: string) => content.includes(t));
      call[1][1] = at >= 0 ? `${content.slice(0, at)}KICKOFF` : `ENVELOPE ${said.join("|")}`;
    }
    if (call[0] === "createTopic" && call[1].systemPrompt) call[1].systemPrompt = "ROLE";
    if (call[0] === "deliverToReviewBySystem" && String(call[1].reason).startsWith("§fanout§")) {
      call[1].reason = formatFanoutComment(JSON.parse(call[1].reason.slice("§fanout§".length)));
    }
  }
  const spoken = (v: any): any => {
    if (typeof v === "string") return v.startsWith("§spend§") ? cases.take(`day spend: ${v.slice("§spend§".length)}`) : v;
    if (Array.isArray(v)) return v.map(spoken);
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, spoken(x)])) : v;
  };
  out = spoken(out) as Row;
  s.strip?.(out);
  return out;
}

export async function same(driver: Driver, s: Scenario): Promise<void> {
  const started = Date.now();
  const planUsage = s.planUsage ? { ...s.planUsage } : undefined;
  const rust = settleTexts(normalize(await driver.call("flow.run", {
    ...s,
    settings: { reviewChecks: [], kickoffRules: "", ...s.settings },
    holds: Object.fromEntries(Object.entries(s.holds ?? {}).map(([k, h]) => [k, { sinceMs: started, ...h }])),
    script: { sentinel: true, asks: asked(s), sheets: sheets(s), selections: selections(s), ...s.script, ...(planUsage ? { planUsage } : {}) },
  }), "", started), s);
  expect(undated(rust)).toEqual(undated(cases.take(`flow: ${s.name}`)));
}

/** A wait held to a date far ahead says how many days are left: that count moves with the calendar. */
function undated(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value).replace(/fra \d{4,} giorni/g, "fra <n> giorni")); // allow-italian: the words of the reason
}
