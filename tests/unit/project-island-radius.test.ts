/**
 * Opening a project must not change its corner (card 61f9d054): one box holds
 * the project in both states, and a row carries its radius, selected or not.
 *
 * @covers LAYOUT-43
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as styles from "../../client/src/lib/selectionStyles";

const radii = (classes: string) => classes.split(/\s+/).filter((c) => /(^|:)rounded(-|$)/.test(c));

describe("project corner, closed and open", () => {
  const source = (file: string) => readFileSync(join(import.meta.dir, "../../client/src/components/Sidebar", file), "utf8");

  test("the box the tree draws around a project, open or closed, has the row's radius", () => {
    // What is really drawn, not what a constant promises: the tree wraps every
    // project in the shell, and the shell takes its class from one constant.
    expect(source("TopicTree.tsx")).toMatch(/<TintedProjectShell key=\{item\.id\} open=\{islandOpen\}/);
    expect(source("TintedProjectShell.tsx")).toContain("<ProjectShell {...props}");
    const used = source("ProjectShell.tsx").match(/className=\{(\w+)\}/);
    expect(used, "the shell's class, the same in both states").not.toBeNull();
    const island = (styles as unknown as Record<string, unknown>)[used![1]!] as string;
    expect(radii(island)).toEqual(["rounded-lg"]);
    for (const state of [{ tab: "closed" }, { tab: "open" }, { tab: "open", focused: true }] as const) {
      expect(radii(styles.sidebarRowCard(state)), JSON.stringify(state)).toEqual(radii(island));
    }
  });
});
