/** @covers PROJECT-LINKS-01 */
import { describe, expect, test } from "bun:test";
import { commandPaths, suggestProject } from "./project-suggest";

const P = [
  { id: "site", name: "Sito Orchard", path: "/w/agency/orchard-site" },
  { id: "forum", name: "River Forum", path: "/w/clients/river-forum" },
  { id: "harbor", name: "Harbor", path: "/w/harbor/harborcms" },
  { id: "mods", name: "harborcms-moduli", path: "/w/harbor/harborcms/modules" },
  { id: "meadow", name: "meadow", path: "/w/meadow" },
  { id: "ada", name: "Ada", path: "/w/agents/ada" },
  { id: "books", name: "finance", path: "/w/agency/conti" },
];
const of = (name: string, paths: string[] = [], who: string[] = []) => suggestProject({ name, paths }, P, who);

describe("suggestProject", () => {
  test("the project's name, whole words, whatever marks and case surround it", () => {
    expect(of("#⏳-river-forum")).toEqual({ projectId: "forum", reason: "name" });
    expect(of("Allarme backup HARBOR: avvisa")).toEqual({ projectId: "harbor", reason: "name" });
    expect(of("Conti: aggiorna e pubblica")).toEqual({ projectId: "books", reason: "name" });
  });
  test("a piece of a word is not a name", () => {
    expect(of("Harbors legge i meadowlands")).toBeNull();
  });
  test("two projects named alike are a doubt, unless one opens the name", () => {
    expect(of("Confronto fra Harbor e Meadow")).toBeNull();
    expect(of("Harbor: numeri per Meadow")).toEqual({ projectId: "harbor", reason: "name" });
  });
  test("the folder answers only when the name does not, and the deepest project wins", () => {
    expect(of("Pulizia", ["/w/harbor/harborcms/modules/run.sh"])).toEqual({ projectId: "mods", reason: "folder" });
    expect(of("Meadow: pulizia", ["/w/harbor/harborcms/run.sh"])).toEqual({ projectId: "meadow", reason: "name" });
    expect(of("Pulizia", ["/w/harborside/run.sh", "/"])).toBeNull();
    expect(of("Pulizia", ["/w/meadow/a.sh", "/w/agency/conti/b.sh"])).toBeNull();
  });
  test("a project named like an agent or a person is not read from a name", () => {
    expect(of("#messages-with-ada", [], ["Ada"])).toBeNull();
    expect(of("Notes", ["/w/agents/ada/bin/x"], ["Ada"])).toEqual({ projectId: "ada", reason: "folder" });
  });
});

test("commandPaths reads the folder, the words and a shell line, never the root nor a relative path", () => {
  expect(commandPaths(["sh", "-lc", "cd /w/meadow && ./go > /tmp/x.log"], "/")).toEqual(["/w/meadow", "/tmp/x.log"]);
  expect(commandPaths(["python3", "/w/harbor/a.py"], "/w/harbor/")).toEqual(["/w/harbor/", "/w/harbor/a.py"]);
});
