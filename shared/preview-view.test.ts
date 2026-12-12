/**
 * @covers PREVIEW-VIEW-01
 */
import { describe, expect, it } from "bun:test";
import { pickPreviewView } from "./preview-view";

describe("pickPreviewView", () => {
  it("opens the sidebar for a card touching the Sidebar components", () => {
    expect(pickPreviewView(["client/src/components/Sidebar/ProjectRow.tsx", "server/x.ts"])).toBe("sidebar");
  });
  it("gives different views to cards touching different views", () => {
    expect(pickPreviewView(["client/src/components/Layout/PaneTabBar.tsx"])).toBe("tabs");
    expect(pickPreviewView(["client/src/components/Board/Card.tsx"])).toBe("board");
    expect(pickPreviewView(["client/src/components/Chat/Composer.tsx"])).toBe("chat");
    expect(pickPreviewView(["client/src/components/Automations/AutomationTable.tsx", "client/src/lib/automations.ts"])).toBe("automations");
  });
  it("takes the most touched view, ties go to the earlier rule", () => {
    expect(pickPreviewView(["client/src/components/Board/A.tsx", "client/src/components/Board/B.tsx", "client/src/components/Sidebar/C.tsx"])).toBe("board");
    expect(pickPreviewView(["client/src/components/Board/A.tsx", "client/src/components/Sidebar/C.tsx"])).toBe("sidebar");
  });
  it("says there is no photo when no file points at a view", () => {
    expect(pickPreviewView(["server/services/tasks.ts", "docs/x.md"])).toBeNull();
    expect(pickPreviewView([])).toBeNull();
  });
  it("ignores test files", () => {
    expect(pickPreviewView(["client/src/components/Sidebar/Row.test.tsx"])).toBeNull();
  });
});
