// @covers SYSTEM-PAGE-01
import { describe, expect, test } from "bun:test";
import { notificationIssues, projectIssues, REWORK_CAUSES, reworkSummary, type ProjectRow, type ReworkCauseId } from "./consistency";
import { RED_BOUNCE_NOTE } from "../services/red-bounce";
import { SERVER_RESTART_NOTE } from "../services/rework-notes";

const project = (id: string, name: string, path: string, archived = false): ProjectRow => ({ id, name, path, archived });

describe("projectIssues", () => {
  test("two live projects with the same path (slash and case ignored) or the same name are duplicates", () => {
    const issues = projectIssues([
      project("a", "Site", "/work/site"),
      project("b", "Other", "/Work/Site/"),
      project("c", "site", "/work/third"),
      project("d", "Unique", "/work/unique"),
    ], []);
    expect(issues).toEqual([
      { kind: "duplicate-path", label: "Other", ref: "b" },
      { kind: "duplicate-name", label: "site", ref: "c" },
    ]);
  });

  test("an archived project is not a duplicate of the live one", () => {
    expect(projectIssues([project("a", "Site", "/work/site"), project("b", "Site", "/work/site", true)], [])).toEqual([]);
  });

  test("a pin with no project, and a pin on an archived project, are problems; a pin on a live project is not", () => {
    const issues = projectIssues(
      [project("a", "Live", "/work/live"), project("b", "Old", "/work/old", true)],
      ["project:/work/live", "project:/work/old/", "project:/work/gone", "topic:abc"],
    );
    expect(issues).toEqual([
      { kind: "pin-archived", label: "Old", ref: "project:/work/old/" },
      { kind: "pin-orphan", label: "/work/gone", ref: "project:/work/gone" },
    ]);
  });

  test("a path that has a live and an archived project is pinned to the live one", () => {
    expect(projectIssues([project("b", "Old", "/work/x", true), project("a", "New", "/work/x")], ["project:/work/x"])).toEqual([]);
  });
});

describe("notificationIssues", () => {
  const facts = {
    unseenKeys: ["topic:live", "topic:gone", "task:t1", "n-1"],
    topicIds: new Set(["live"]),
    unseenReviewTargets: ["t1", "t2"],
    reviewTaskIds: new Set(["t1"]),
  };

  test("an unseen key on a missing chat and an unseen review of a card that left review are found", () => {
    expect(notificationIssues(facts)).toEqual({ ghostTopics: ["topic:gone"], staleReviews: ["t2"] });
  });

  test("everything pointing at something real is clean", () => {
    expect(notificationIssues({ ...facts, unseenKeys: ["topic:live"], unseenReviewTargets: ["t1"] })).toEqual({ ghostTopics: [], staleReviews: [] });
  });
});

describe("reworkSummary", () => {
  const counts = (over: Partial<Record<ReworkCauseId, number>>) => ({ ...Object.fromEntries(REWORK_CAUSES.map((c) => [c.id, 0])), ...over }) as Record<ReworkCauseId, number>;

  test("at the threshold it is fine, above it names the total and the top cause", () => {
    expect(reworkSummary(counts({ "checks-red": 15 }), 15)).toBeNull();
    expect(reworkSummary(counts({ "checks-red": 9, "server-restart": 7 }), 15)).toEqual({
      total: 16, threshold: 15, top: { id: "checks-red", label: "red checks", count: 9 },
    });
  });

  test("the causes open with the words the writers use", () => {
    const prefixOf = (id: ReworkCauseId) => REWORK_CAUSES.find((c) => c.id === id)?.prefix;
    expect(prefixOf("checks-red")).toBe(RED_BOUNCE_NOTE);
    expect(prefixOf("server-restart")).toBe(SERVER_RESTART_NOTE);
  });
});
