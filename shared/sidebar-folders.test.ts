/**
 * @covers TOPIC-FOLDER-03
 */
import { describe, expect, test } from "bun:test";
import { folderEntries, moveEntry, nextEntry, refuseFolderParent, removeFolder, type SidebarFolder, type SidebarFolderTree } from "./sidebar-folders";

const folder = (id: string, parentId: string | null, position = 0): SidebarFolder => ({ id, name: id, color: null, icon: null, parentId, open: true, position });
const tree: SidebarFolderTree = {
  folders: [folder("a", null, 0), folder("sub", "a", 1), folder("b", null, 1)],
  items: [
    { key: "project:/one", folderId: "a", position: 0 },
    { key: "project:/two", folderId: "a", position: 2 },
    { key: "chat", folderId: "sub", position: 0 },
  ],
};
const names = (t: SidebarFolderTree, id: string | null) => folderEntries(t, id).map((e) => ("folder" in e.ref ? e.ref.folder : e.ref.item));

describe("the depth of the folders", () => {
  test("two levels are the most, counted with what a moved folder carries", () => {
    expect(refuseFolderParent(tree.folders, null, "a")).toBeNull();
    expect(refuseFolderParent(tree.folders, null, "sub")).toBe("too_deep");
    expect(refuseFolderParent(tree.folders, "b", "a")).toBeNull();
    // `a` holds a folder of its own: inside another it would make a third level.
    expect(refuseFolderParent(tree.folders, "a", "b")).toBe("too_deep");
  });

  test("a folder never goes inside itself, and unknown ids are refused", () => {
    expect(refuseFolderParent(tree.folders, "a", "a")).toBe("cycle");
    expect(refuseFolderParent(tree.folders, "a", "sub")).toBe("cycle");
    expect(refuseFolderParent(tree.folders, "a", "nope")).toBe("unknown_folder");
  });
});

describe("moving", () => {
  test("before a given entry, and back with the entry that followed", () => {
    const ref = { item: "project:/two" };
    expect(nextEntry(tree, { item: "project:/one" })).toEqual({ folder: "sub" });
    const moved = moveEntry(tree, ref, "a", { item: "project:/one" });
    expect("tree" in moved && names(moved.tree, "a")).toEqual(["project:/two", "project:/one", "sub"]);
  });

  test("to the first level an item is unfiled", () => {
    const moved = moveEntry(tree, { item: "chat" }, null);
    expect("tree" in moved && moved.tree.items.map((i) => i.key)).toEqual(["project:/one", "project:/two"]);
  });
});

describe("deleting a folder", () => {
  test("what it held goes one level up, in its place", () => {
    expect(names(removeFolder(tree, "sub"), "a")).toEqual(["project:/one", "chat", "project:/two"]);
    const flat = removeFolder(tree, "a");
    expect(names(flat, null)).toEqual(["sub", "b"]);
    expect(flat.items.map((i) => i.key)).toEqual(["chat"]);
  });
});
