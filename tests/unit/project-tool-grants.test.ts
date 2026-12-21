/**
 * "Consenti sempre in questo progetto": a grant that belongs to one project.
 * @covers PERMPOL-06
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { addProjectToolGrant, addToolGrant, decideGrantForToolInProject, listProjectGrantPatterns } from "../../server/lib/tool-grants";
import { insertProject, openPolicyTestDb, type TestDb } from "../../server/lib/permission-policy-test-support";

let t: TestDb;
beforeAll(() => {
  t = openPolicyTestDb();
  insertProject(t.db, { id: "alpha", path: "/work/alpha" });
  insertProject(t.db, { id: "beta", path: "/work/beta" });
});
afterAll(() => t.close());

describe("PERMPOL-06 project-scoped tool grants", () => {
  test("a grant covers its own project and no other", () => {
    expect(addProjectToolGrant("alpha", "mcp__gateway__*", "sess-1")).toBe(true);
    expect(decideGrantForToolInProject("mcp__gateway__kiwi__search", "alpha")).toBe("allow");
    expect(decideGrantForToolInProject("mcp__gateway__kiwi__search", "beta")).toBe("ask");
    expect(decideGrantForToolInProject("mcp__gateway__kiwi__search", null)).toBe("ask");
    expect(listProjectGrantPatterns("beta")).toEqual([]);
  });

  test("it is idempotent", () => {
    expect(addProjectToolGrant("alpha", "WebSearch")).toBe(true);
    expect(addProjectToolGrant("alpha", "WebSearch")).toBe(true);
    expect(listProjectGrantPatterns("alpha").filter((p) => p === "WebSearch")).toHaveLength(1);
  });

  test("a bare star or an empty pattern is never a grant", () => {
    expect(addProjectToolGrant("alpha", "*")).toBe(false);
    expect(addProjectToolGrant("alpha", "   ")).toBe(false);
    expect(addProjectToolGrant("", "Write")).toBe(false);
    expect(decideGrantForToolInProject("Write", "alpha")).toBe("ask");
  });

  test("a global grant still applies in every project, and Topics' own tools never ask", () => {
    addToolGrant("NotebookEdit");
    expect(decideGrantForToolInProject("NotebookEdit", "beta")).toBe("allow");
    expect(decideGrantForToolInProject("mcp__topics__update_task", "beta")).toBe("allow");
  });

  test("deleting the project removes its grants", () => {
    insertProject(t.db, { id: "gamma", path: "/work/gamma" });
    addProjectToolGrant("gamma", "Write");
    t.db.prepare("DELETE FROM projects WHERE id = 'gamma'").run();
    expect(listProjectGrantPatterns("gamma")).toEqual([]);
  });
});
