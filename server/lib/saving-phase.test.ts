/**
 * The same rules as the terminal hook (`quota-reserve-hook.mjs`: savingPhase, matchBudget, isConfirm),
 * pinned with the same cases so the two cannot drift apart unnoticed.
 *
 * @covers USAGE-34
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConfirmWord, matchProject, readBudgets, resetBudgetsCacheForTests, savingUntil, savingVerdict } from "./saving-phase";

const NOW = Date.parse("2026-12-05T12:00:00+01:00");
const UNTIL = "2026-12-06T10:30:00+01:00";
const doc = {
  risparmio: { until: UNTIL },
  projects: {
    PoP: { match: ["PoP"], priority: "bassa" },
    winfleet: { match: ["-home-dev-Projects-winfleet"], priority: "bassa", label: "Winfleet" },
    jarvis: { match: ["-home-dev--claude-jarvis"], priority: "normale" },
    office: { match: ["-home-dev-Projects-office"], priority: "alta" },
    englishTwin: { match: ["english-twin"], priority: "low" },
  },
};

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "saving-phase-")); file = join(dir, "budgets.json"); resetBudgetsCacheForTests(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const write = (d: unknown) => writeFileSync(file, typeof d === "string" ? d : JSON.stringify(d));

describe("savingUntil", () => {
  test("on before the deadline, off at and after it, off without the key", () => {
    expect(savingUntil(doc, NOW)).toBe(Date.parse(UNTIL));
    expect(savingUntil(doc, Date.parse(UNTIL))).toBeNull();
    expect(savingUntil(doc, Date.parse(UNTIL) + 1)).toBeNull();
    expect(savingUntil({ projects: {} }, NOW)).toBeNull();
    expect(savingUntil({ risparmio: { until: "not a date" } }, NOW)).toBeNull();
    expect(savingUntil({ risparmio: "yes" }, NOW)).toBeNull();
    expect(savingUntil(null, NOW)).toBeNull();
  });
});

describe("matchProject: the folder written like Claude Code's project dirs", () => {
  test("slashes and dots become dashes, then a substring match", () => {
    expect(matchProject("/home/dev/Projects/winfleet", doc)?.name).toBe("winfleet");
    expect(matchProject("/home/dev/.claude/jarvis", doc)?.name).toBe("jarvis");
    expect(matchProject("/home/dev/Projects/other", doc)).toBeNull();
    expect(matchProject(null, doc)).toBeNull();
  });
});

describe("savingVerdict", () => {
  test("a non-work project during the phase asks, with the project's label", () => {
    write(doc);
    expect(savingVerdict("/home/dev/Projects/winfleet", NOW, file)).toEqual({ until: Date.parse(UNTIL), label: "Winfleet" });
    expect(savingVerdict("/tmp/PoP-demo", NOW, file)?.label).toBe("PoP");
    expect(savingVerdict("/tmp/english-twin", NOW, file)?.label).toBe("englishTwin");
  });
  test("a work project passes", () => {
    write(doc);
    expect(savingVerdict("/home/dev/Projects/office", NOW, file)).toBeNull();
    expect(savingVerdict("/home/dev/.claude/jarvis", NOW, file)).toBeNull();
  });
  test("an expired phase passes", () => {
    write(doc);
    expect(savingVerdict("/home/dev/Projects/winfleet", Date.parse(UNTIL) + 1000, file)).toBeNull();
  });
  test("a missing, broken or wrongly shaped file passes", () => {
    expect(savingVerdict("/home/dev/Projects/winfleet", NOW, join(dir, "absent.json"))).toBeNull();
    write("{ this is not json");
    expect(savingVerdict("/home/dev/Projects/winfleet", NOW, file)).toBeNull();
    write("[1,2]");
    expect(savingVerdict("/home/dev/Projects/winfleet", NOW, file)).toBeNull();
    write({ risparmio: { until: UNTIL }, projects: "nope" });
    expect(savingVerdict("/home/dev/Projects/winfleet", NOW, file)).toBeNull();
  });
});

describe("the cached read", () => {
  test("is parsed again only when the file changes", () => {
    write(doc);
    const first = readBudgets(file);
    expect(readBudgets(file)).toBe(first);
    write({ ...doc, risparmio: { until: "2027-01-01T00:00:00Z" } });
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    const second = readBudgets(file);
    expect(second).not.toBe(first);
    expect(savingUntil(second, NOW)).toBe(Date.parse("2027-01-01T00:00:00Z"));
  });
  test("a file that disappears stops the brake at once", () => {
    write(doc);
    expect(savingVerdict("/tmp/PoP-demo", NOW, file)).not.toBeNull();
    rmSync(file);
    expect(savingVerdict("/tmp/PoP-demo", NOW, file)).toBeNull();
  });
});

describe("isConfirmWord", () => {
  test("the five words, tolerant of case, quotes and a final dot", () => {
    for (const w of ["procedi", "Procedi", "sì", "si", "OK", "vai", " vai! ", "«procedi»", "ok."]) expect(isConfirmWord(w)).toBe(true);
  });
  test("anything else is a message", () => {
    for (const w of ["procedi con il refactor", "no", "", "okay", "vai avanti"]) expect(isConfirmWord(w)).toBe(false);
    expect(isConfirmWord(undefined)).toBe(false);
  });
});
