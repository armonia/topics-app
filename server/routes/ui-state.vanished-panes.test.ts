/**
 * The pane of a vanished folder, when the real one is already there.
 *
 * Happened on 02/09/2026: a project reached through a symlink had two panes.
 * Cleaning the DB was not enough — the client pushed its `pane-store-v2` back
 * from localStorage and the duplicate returned ten minutes later. So the filter
 * sits on the WRITE, and the «only if the twin is there» condition is what stops
 * an unmounted external disk from losing its panes.
 *
 * @covers PROJ-ID-03
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { realpathSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dropVanishedProjectPanes } from "./ui-state";

const paneKey = (p: string) => "project:" + encodeURIComponent(p);
let realDir: string;

beforeEach(() => {
  realDir = join(homedir(), "Projects", "zz-pane-test-" + Date.now());
  mkdirSync(realDir, { recursive: true });
});
afterEach(() => rmSync(realDir, { recursive: true, force: true }));

describe("dropVanishedProjectPanes", () => {
  it("il pannello della cartella sparita confluisce in quello vero", () => {
    const vanished = join(homedir(), ".app-data", "workspace", realDir.split("/").pop()!);
    const input = { panes: { [paneKey(vanished)]: { a: 1 }, [paneKey(realDir)]: { a: 2 } } };
    const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
    expect(Object.keys(output.panes)).toEqual([paneKey(realDir)]);
    expect(output.panes[paneKey(realDir)]).toEqual({ a: 2 });
  });

  it("LA FILA DELLE TAB e' cio' che si vedeva doppio: l'id vecchio va rimappato, non lasciato", () => {
    const vanished = join(homedir(), ".app-data", "workspace", realDir.split("/").pop()!);
    const input = {
      panes: { [paneKey(realDir)]: { a: 1 } },
      groups: { "group:default": { paneIds: [paneKey(vanished), "terminal:x", paneKey(realDir)] } },
    };
    const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
    expect(output.groups["group:default"].paneIds).toEqual([paneKey(realDir), "terminal:x"]);
  });

  it("rimappa anche un projectPath scritto per esteso, non solo l'id", () => {
    const vanished = join(homedir(), ".app-data", "workspace", realDir.split("/").pop()!);
    const input = { panes: { [paneKey(realDir)]: { a: 1 } }, closedStack: [{ projectPath: vanished }] };
    const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
    expect(output.closedStack[0].projectPath).toBe(realDir);
  });

  it("a tab on a symlink (moved folder) follows the real path", () => {
    const link = join(homedir(), "Projects", "zz-pane-link-" + Date.now());
    symlinkSync(realDir, link);
    try {
      const input = {
        panes: { [paneKey(link)]: { a: 1 } },
        groups: { "group:default": { paneIds: [paneKey(link)] } },
      };
      const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
      expect(Object.keys(output.panes)).toEqual([paneKey(realpathSync(realDir))]);
      expect(output.groups["group:default"].paneIds).toEqual([paneKey(realpathSync(realDir))]);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it("NON tocca una cartella sparita senza gemello: un disco smontato non perde i pannelli", () => {
    const unmounted = "/Volumes/Esterno/progetto-che-non-c-e";
    const input = { panes: { [paneKey(unmounted)]: { a: 1 } } };
    const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
    expect(Object.keys(output.panes)).toEqual([paneKey(unmounted)]);
  });

  it("non tocca le altre chiavi né i pannelli non-progetto", () => {
    const input = { panes: { "terminal:abc": { a: 1 } } };
    expect(dropVanishedProjectPanes(input, "sidebar-state")).toBe(input);
    const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
    expect(Object.keys(output.panes)).toEqual(["terminal:abc"]);
  });
  it("the remapped old id is tombstoned, so a client holding it stops pushing it back", () => {
    const link = join(homedir(), "Projects", "zz-pane-link-tomb-" + Date.now());
    symlinkSync(realDir, link);
    try {
      const input = {
        panes: { [paneKey(link)]: { a: 1 }, [paneKey(realDir)]: { a: 2 } },
        tombstones: {},
      };
      // A second write that already carries the old id's tombstone must not
      // turn it into a close of the real project.
      const again = dropVanishedProjectPanes({ ...input, tombstones: { [paneKey(link)]: 5 } }, "pane-store-v2") as any;
      expect(again.tombstones[paneKey(realDir)]).toBeUndefined();
      const output = dropVanishedProjectPanes(input, "pane-store-v2") as any;
      expect(Object.keys(output.panes)).toEqual([paneKey(realDir)]);
      expect(typeof output.tombstones[paneKey(link)]).toBe("number");
      expect(output.tombstones[paneKey(realDir)]).toBeUndefined();
    } finally {
      rmSync(link, { force: true });
    }
  });
});
