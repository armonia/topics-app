/**
 * "Approva per me", policy axis: topic -> project -> app setting -> review.
 * Real database built by the real migrations.
 * @covers PERMPOL-01, PERMPOL-02, PERMPOL-07
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  DEFAULT_PERMISSION_POLICY,
  effectivePolicyForTopic,
  globalPermissionPolicy,
  legacyAutonomyForPolicy,
  permissionRulesForPath,
  projectDefaultPolicy,
  projectForPath,
  resolvePolicyChain,
} from "../../server/lib/permission-policy";
import { autonomyForPermissionMode, permissionModeAsks, permissionModeForAutonomy } from "../../server/lib/autonomy-mode";
import { insertProject, openPolicyTestDb, setGlobalPolicy, type TestDb } from "../../server/lib/permission-policy-test-support";

let t: TestDb;
beforeAll(() => {
  t = openPolicyTestDb();
  insertProject(t.db, { id: "repo", path: "/work/repo", policy: "ask", rules: "  never deploy  " });
  insertProject(t.db, { id: "nested", path: "/work/repo/packages/app", policy: null });
  insertProject(t.db, { id: "old", path: "/work/old", policy: "yolo", archived: 1 });
});
afterAll(() => t.close());

describe("PERMPOL-01 the policy chain", () => {
  test("a fresh install is review, and an unknown value counts as not set", () => {
    expect(DEFAULT_PERMISSION_POLICY).toBe("review");
    expect(resolvePolicyChain([null, undefined, "bogus", ""])).toBe("review");
    expect(resolvePolicyChain([null, "bogus", "auto-apply", "yolo"])).toBe("auto-apply");
  });

  test("topic beats project beats global beats review", () => {
    setGlobalPolicy(t.db, null);
    expect(globalPermissionPolicy(t.db)).toBe("review");
    // No project, no topic choice: review.
    expect(effectivePolicyForTopic(t.db, { project_path: "/elsewhere" })).toBe("review");
    // The project's own value reaches the topic that has none.
    expect(effectivePolicyForTopic(t.db, { permission_policy: null, project_path: "/work/repo" })).toBe("ask");
    // The topic's own value wins over the project.
    expect(effectivePolicyForTopic(t.db, { permission_policy: "yolo", project_path: "/work/repo" })).toBe("yolo");
  });

  test("a project with no policy falls to the app setting", () => {
    setGlobalPolicy(t.db, "auto-apply");
    expect(globalPermissionPolicy(t.db)).toBe("auto-apply");
    expect(projectDefaultPolicy(t.db, "/work/repo/packages/app/src")).toBe("auto-apply");
    // A project that chose still beats the global one.
    expect(projectDefaultPolicy(t.db, "/work/repo")).toBe("ask");
    expect(effectivePolicyForTopic(t.db, { project_path: "/elsewhere" })).toBe("auto-apply");
    setGlobalPolicy(t.db, null);
  });

  test("an app setting with garbage in it reads as review", () => {
    setGlobalPolicy(t.db, "everything");
    expect(globalPermissionPolicy(t.db)).toBe("review");
    setGlobalPolicy(t.db, null);
  });

  test("review is stored as auto-apply for readers of the legacy level, the rest map to themselves", () => {
    expect(legacyAutonomyForPolicy("review")).toBe("auto-apply");
    expect(legacyAutonomyForPolicy("ask")).toBe("ask");
    expect(legacyAutonomyForPolicy("auto-apply")).toBe("auto-apply");
    expect(legacyAutonomyForPolicy("yolo")).toBe("yolo");
  });
});

describe("PERMPOL-02 the project of a path", () => {
  test("exact path and anything under it", () => {
    expect(projectForPath(t.db, "/work/repo")?.id).toBe("repo");
    expect(projectForPath(t.db, "/work/repo/src/deep")?.id).toBe("repo");
  });

  test("the longest containing project wins", () => {
    expect(projectForPath(t.db, "/work/repo/packages/app")?.id).toBe("nested");
    expect(projectForPath(t.db, "/work/repo/packages/app/x")?.id).toBe("nested");
    expect(projectForPath(t.db, "/work/repo/packages/other")?.id).toBe("repo");
  });

  test("a sibling folder that merely shares the prefix is not inside", () => {
    expect(projectForPath(t.db, "/work/repo-two")).toBeNull();
  });

  test("archived projects and empty paths match nothing", () => {
    expect(projectForPath(t.db, "/work/old")).toBeNull();
    expect(projectForPath(t.db, "")).toBeNull();
    expect(projectForPath(t.db, null)).toBeNull();
    expect(projectForPath(t.db, undefined)).toBeNull();
  });

  test("the project rules come back trimmed and capped, empty when there are none", () => {
    expect(permissionRulesForPath(t.db, "/work/repo/src")).toBe("never deploy");
    expect(permissionRulesForPath(t.db, "/nowhere")).toBe("");
  });
});

describe("PERMPOL-07 the policy in the CLI permission mode", () => {
  test("review maps to the mode that asks for everything non read-only", () => {
    expect(permissionModeForAutonomy("review")).toBe("default");
    expect(permissionModeAsks(permissionModeForAutonomy("review"))).toBe(true);
  });

  test("the three legacy levels keep their modes", () => {
    expect(permissionModeForAutonomy("ask")).toBe("plan");
    expect(permissionModeForAutonomy("auto-apply")).toBe("acceptEdits");
    expect(permissionModeForAutonomy("yolo")).toBe("bypassPermissions");
  });

  test("an adopted session never comes back as review", () => {
    expect(autonomyForPermissionMode("default")).toBeNull();
    expect(autonomyForPermissionMode("acceptEdits")).toBe("auto-apply");
  });
});
