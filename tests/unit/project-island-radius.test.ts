/**
 * Opening a project must not change its corner (card 61f9d054): the open
 * project's card and the closed project's row carry the same radius class.
 *
 * @covers LAYOUT-43
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as styles from "../../client/src/lib/selectionStyles";

const radii = (classes: string) => classes.split(/\s+/).filter((c) => /(^|:)rounded(-|$)/.test(c));

describe("project corner, closed and open", () => {
  test("the class the tree puts on an open project has the row's radius", () => {
    const tree = readFileSync(join(import.meta.dir, "../../client/src/components/Sidebar/TopicTree.tsx"), "utf8");
    // What the tree really puts on the island, not what a constant promises.
    const used = tree.match(/className=\{islandOpen \? `\$\{(\w+)(\([^)]*\))?\}/);
    expect(used, "the island's class in TopicTree").not.toBeNull();
    const [, name, call] = used!;
    const value = (styles as unknown as Record<string, unknown>)[name!];
    const island = call ? (value as (open: boolean) => string)(true) : (value as string);
    const row = styles.sidebarRowCard({ tab: "closed" });
    expect(radii(row)).toEqual(["rounded-lg"]);
    expect(radii(island)).toEqual(radii(row));
  });
});
