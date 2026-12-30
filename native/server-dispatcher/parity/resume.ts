/** Parity cases of the resume envelopes, read out of Bun's `createResume` on a stub context. */
import { describe, expect, test } from "bun:test";
import * as board from "../../../shared/board";
import { isSqliteBusy } from "../../../server/lib/sqlite-busy";
import { createResume } from "../../../server/services/task-dispatcher-resume";
import type { Driver } from "../driver";

const nothing = () => {};

/** The smallest context a resume with a free seat runs through; `sent` gets the content of the turn. */
function stubContext(card: Record<string, unknown>, cap: number, sent: string[]) {
  const core = {
    attemptCap: () => cap, beginDelegated: () => undefined, clock: () => 0, delegatedPolicy: () => undefined,
    deps: {
      svc: {
        get: () => ({ task: card }), projectPaused: () => false, setDispatchState: () => card,
        getBoardSettings: () => ({ dispatchTimeoutMin: 20, dispatchIdleMin: 5 }), claimNudge: () => "", owedAnswers: () => null,
      },
      runTurn: async (_key: string, content: string) => { sent.push(content); },
    },
    heldWritten: new Map(), inFlight: new Map(), log: nothing, noCheckExemptions: new Map(), carriedAnswers: new Map(), recordDelegated: nothing,
    slotWaits: new Map(), waitingForSlot: new Map(), shared: { resumeStagger: 0, lastAdmissionAt: 0 },
  };
  return {
    core,
    runs: { clearSlotWait: nothing, beginRun: () => 1, ownsRun: () => false, endRun: nothing, drainBlock: () => null },
    admission: {
      inResourcesMode: () => false, localTurns: () => 0, currentCap: () => 10, admissionVerdictNow: () => ({}),
      spendBrake: { dayBlock: () => null, taskBlock: () => null }, pressureBlock: () => null,
    },
    hold: { taskPlanWait: () => null },
    usage: { anchorUsage: () => null, startLiveTurn: nothing, bookUsageFloor: nothing },
    queue: { emit: nothing },
    tick: { tick: async () => {} },
  } as never;
}

/** The clock line is read at call time on each side: it is compared by the helper cases. */
const withoutClock = (text: string) => text.replace(/^THE USER'S CLOCK:.*$/m, "CLOCK");

export function resumeCases(driver: Driver): void {
  describe("resume", () => {
    test("the board rules, byte for byte", async () => {
      const got = await driver.call("resume.rules") as Record<string, string>;
      for (const [name, value] of Object.entries(got)) expect({ name, value }).toEqual({ name, value: (board as Record<string, unknown>)[name] as string });
    });

    test("buildResume", async () => {
      const resume = createResume(stubContext({}, 2, []));
      for (const message of ["fix it", "", "   \n\t ", "\u00a0\ufeff", "\u0085", "  two\nlines  "]) {
        for (const bar of [undefined, null, "", "green"]) {
          const card = { id: "t-1", bar };
          const expected = withoutClock(resume.buildResume(card as never, message));
          expect(await driver.call("resume.buildResume", { id: "t-1", message, hasBar: !!bar, clock: "CLOCK" })).toBe(expected);
        }
      }
      resume.dispose();
    });

    test("continue nudge, ordinary and last turn", async () => {
      for (const [attempts, cap] of [[0, 2], [1, 2], [2, 2], [3, 2]] as const) {
        const sent: string[] = [];
        const card = { id: "t-1", projectId: "p", status: "in_progress", assignedTopicId: "abcdefghij", dispatchAttempts: attempts };
        const resume = createResume(stubContext(card, cap, sent));
        await resume.resume("t-1", "", { continuation: true });
        resume.dispose();
        expect(sent.length).toBe(1);
        expect(await driver.call("resume.continueNudge", { id: "t-1", lastChance: attempts >= cap })).toBe(sent[0]!);
      }
    });

    test("isSqliteBusy, errors that are not busy included", async () => {
      const cases: Array<[string | undefined, string]> = [
        ["SQLITE_BUSY", "x"], ["SQLITE_LOCKED", "x"], [undefined, "Database is LOCKED"], [undefined, "sqlite_busy here"],
        ["SQLITE_CONSTRAINT", "constraint failed"], [undefined, "boom"], [undefined, ""],
      ];
      for (const [code, message] of cases) {
        const error = Object.assign(new Error(message), code ? { code } : {});
        expect(await driver.call("resume.isSqliteBusy", { code, message })).toBe(isSqliteBusy(error));
      }
    });
  });
}
