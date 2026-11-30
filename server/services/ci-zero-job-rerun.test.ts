/**
 * A CI THAT CLOSES ITS RUNS WITH ZERO JOBS IS RESTARTED, WITHIN A CEILING.  @covers LAND-22
 *
 * What this protects: only a COMPLETED run with no job at all is asked to run
 * again (a run with jobs has a verdict, red included, and re-running it would
 * throw that verdict away), at most one attempt every ten minutes and six per
 * delivered commit, with the count on the card so a restart does not hand out
 * six fresh attempts.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { TASKS_DDL } from "../db/test-schema";
import {
  rerunZeroJobRuns, sqliteZeroJobRerunStore, ZERO_JOB_RERUN_MAX, ZERO_JOB_RERUN_PAUSE_MS,
  type ZeroJobRerunPort, type ZeroJobRerunRecord, type ZeroJobRerunStore, type ZeroJobRun,
} from "./ci-zero-job-rerun";

const COMMIT = "bdfcf0cb";
const CI_PATH = ".github/workflows/ci.yml";
const NOW = 1_764_000_000_000;

function memoryStore(seed?: ZeroJobRerunRecord): ZeroJobRerunStore {
  const rows = new Map<string, ZeroJobRerunRecord>();
  if (seed) rows.set("card", seed);
  return { get: (id) => rows.get(id), set: (id, rec) => { rows.set(id, rec); } };
}

/** The three GitHub calls, answered from a table, counting what was asked. */
function fakePort(runs: ZeroJobRun[], jobsOf: Record<number, number>, over?: {
  runsError?: string; jobsError?: string; rerunError?: string;
}) {
  const asked = { runs: 0, jobs: [] as number[], rerun: [] as number[] };
  const port: ZeroJobRerunPort = {
    runs: async () => {
      asked.runs += 1;
      return over?.runsError ? { ok: false, error: over.runsError } : { ok: true, value: runs };
    },
    jobs: async (_repo, runId) => {
      asked.jobs.push(runId);
      if (over?.jobsError) return { ok: false, error: over.jobsError };
      return { ok: true, value: new Array(jobsOf[runId] ?? 0).fill({}) };
    },
    rerun: async (_repo, runId) => {
      asked.rerun.push(runId);
      return over?.rerunError ? { ok: false, error: over.rerunError } : { ok: true, value: undefined };
    },
  };
  return { port, asked };
}

const ask = (port: ZeroJobRerunPort, store: ZeroJobRerunStore, now = NOW) =>
  rerunZeroJobRuns({ taskId: "card", repo: "o/r", commit: COMMIT, port, store, now: () => now });

describe("rerunZeroJobRuns", () => {
  test("a completed run of ci.yml with no job at all is asked to run again", async () => {
    const { port, asked } = fakePort([{ id: 7, status: "completed", conclusion: "failure", path: CI_PATH }], { 7: 0 });
    const store = memoryStore();
    const out = await ask(port, store);
    expect(out).toEqual({ kind: "rerun", runs: [7], tries: 1, failed: [] });
    expect(asked.rerun).toEqual([7]);
    expect(store.get("card")).toEqual({ commit: COMMIT, at: NOW, tries: 1 });
  });

  test("a completed run WITH jobs is never re-run, red included: it has a verdict", async () => {
    const { port, asked } = fakePort([{ id: 8, status: "completed", conclusion: "failure", path: CI_PATH }], { 8: 4 });
    const out = await ask(port, memoryStore());
    expect(out).toEqual({ kind: "none" });
    expect(asked.rerun).toEqual([]);
  });

  test("a run still going is left alone: it may yet report its jobs", async () => {
    const { port, asked } = fakePort([{ id: 9, status: "in_progress", conclusion: null, path: CI_PATH }], {});
    const out = await ask(port, memoryStore());
    expect(out).toEqual({ kind: "none" });
    expect(asked.jobs).toEqual([]);
    expect(asked.rerun).toEqual([]);
  });

  test("a run of ANOTHER workflow of the same commit is out of scope", async () => {
    const { port, asked } = fakePort([{ id: 10, status: "completed", conclusion: "failure", path: ".github/workflows/release.yml" }], { 10: 0 });
    expect(await ask(port, memoryStore())).toEqual({ kind: "none" });
    expect(asked.rerun).toEqual([]);
  });

  test("one attempt per pause: a second ask inside it does not even read GitHub", async () => {
    const runs: ZeroJobRun[] = [{ id: 7, status: "completed", conclusion: "failure", path: CI_PATH }];
    const { port, asked } = fakePort(runs, { 7: 0 });
    const store = memoryStore();
    await ask(port, store);
    expect(await ask(port, store, NOW + ZERO_JOB_RERUN_PAUSE_MS - 1)).toEqual({ kind: "too-soon" });
    expect(asked.runs).toBe(1);
    const again = await ask(port, store, NOW + ZERO_JOB_RERUN_PAUSE_MS);
    expect(again).toEqual({ kind: "rerun", runs: [7], tries: 2, failed: [] });
    expect(asked.rerun).toEqual([7, 7]);
  });

  test("the ceiling of attempts holds, and another commit starts its own count", async () => {
    const { port, asked } = fakePort([{ id: 7, status: "completed", conclusion: "failure", path: CI_PATH }], { 7: 0 });
    const store = memoryStore({ commit: COMMIT, at: 0, tries: ZERO_JOB_RERUN_MAX });
    expect(await ask(port, store)).toEqual({ kind: "capped", tries: ZERO_JOB_RERUN_MAX });
    expect(asked.rerun).toEqual([]);
    const next = await rerunZeroJobRuns({ taskId: "card", repo: "o/r", commit: "99999999", port, store, now: () => NOW });
    expect(next).toEqual({ kind: "rerun", runs: [7], tries: 1, failed: [] });
  });

  test("GitHub unreadable is said, not guessed", async () => {
    const { port } = fakePort([], {}, { runsError: "gh api: 503" });
    expect(await ask(port, memoryStore())).toEqual({ kind: "unreadable", error: "gh api: 503" });
  });

  test("a refused rerun is not an attempt spent: the count stays where it was", async () => {
    const { port } = fakePort([{ id: 7, status: "completed", conclusion: "failure", path: CI_PATH }], { 7: 0 },
      { rerunError: "gh run rerun: 403" });
    const store = memoryStore();
    const out = await ask(port, store);
    expect(out).toEqual({ kind: "rerun", runs: [], tries: 0, failed: ["gh run rerun: 403"] });
    expect(store.get("card")?.tries).toBe(0);
  });
});

describe("sqliteZeroJobRerunStore", () => {
  test("the count lives on the card, so a restart does not hand out fresh attempts", () => {
    const db = new Database(":memory:");
    db.run(TASKS_DDL);
    db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('card', 'p1', 'x', 'review', '2026-11-29T00:00:00Z', '2026-11-29T00:00:00Z')");
    sqliteZeroJobRerunStore(db).set("card", { commit: COMMIT, at: NOW, tries: 3 });
    // A store built again over the same db is what a restarted server reads.
    expect(sqliteZeroJobRerunStore(db).get("card")).toEqual({ commit: COMMIT, at: NOW, tries: 3 });
    expect(sqliteZeroJobRerunStore(db).get("never-asked")).toBeUndefined();
  });
});
