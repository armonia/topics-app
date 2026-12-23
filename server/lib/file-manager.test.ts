/** @covers FILE-03, FILE-31 */
import { describe, expect, test } from "bun:test";
import { fileManagerCommand, fileManagerFailed } from "./file-manager";

describe("fileManagerCommand", () => {
  test("macOS: reveal selects the item, open shows the folder", () => {
    expect(fileManagerCommand("reveal", "/p/site", "darwin")).toEqual(["open", "-R", "/p/site"]);
    expect(fileManagerCommand("open", "/p/site", "darwin")).toEqual(["open", "/p/site"]);
  });

  test("macOS: opening an application bundle never launches it", () => {
    expect(fileManagerCommand("open", "/p/Thing.app", "darwin")).toEqual(["open", "-R", "/p/Thing.app"]);
  });

  test("Windows uses Explorer, Linux the desktop's own file manager", () => {
    expect(fileManagerCommand("reveal", "C:\\p\\site", "win32")).toEqual(["explorer.exe", "/select,C:\\p\\site"]);
    expect(fileManagerCommand("open", "C:\\p\\site", "win32")).toEqual(["explorer.exe", "C:\\p\\site"]);
    expect(fileManagerCommand("reveal", "/p/site", "linux")).toEqual(["xdg-open", "/p"]);
    expect(fileManagerCommand("open", "/p/site", "linux")).toEqual(["xdg-open", "/p/site"]);
  });
});

test("Explorer's exit code 1 is not a failure, a deadline is", () => {
  expect(fileManagerFailed(1, "win32")).toBe(false);
  expect(fileManagerFailed(null, "win32")).toBe(true);
  expect(fileManagerFailed(1, "darwin")).toBe(true);
  expect(fileManagerFailed(0, "linux")).toBe(false);
});
