/**
 * Showing a folder must never START anything. The links and the packages are
 * real, on disk; the command is injected and only recorded: no test here runs
 * `open`, Explorer or `xdg-open`.
 *
 * @covers FILE-03, FILE-31
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFilesRouter } from "../routes/files";
import { fileManagerCommand, fileManagerFailed, isPlainFolder } from "./file-manager";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";

/** Every extension macOS is known to start, install or load something from. */
const NAMED = [
  "app", "bundle", "framework", "pkg", "mpkg", "plugin", "prefpane", "saver", "action", "workflow",
  "xcodeproj", "xcworkspace", "sparsebundle", "kext", "appex", "service", "component", "qlgenerator", "mdimporter", "wdgt",
];

let root = "";
let project = "";
let ran: string[][] = [];

const link = (target: string, name: string) => symlinkSync(target, join(project, name), "junction");
const folder = (...parts: string[]) => mkdirSync(join(...parts), { recursive: true });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "file-manager-")));
  project = join(root, "project");
  folder(project, "src");
  folder(project, "sito.armonia.io", "pages");
  folder(project, ".config");
  folder(project, "dist", "Thing.app", "Contents", "MacOS");
  folder(project, "Bare", "Contents");
  writeFileSync(join(project, "Bare", "Contents", "Info.plist"), "<plist/>");
  folder(project, "Thing.inventata");
  for (const ext of NAMED) folder(project, "named", `x.${ext}`);
  folder(root, "outside", "Other.app");
  folder(root, "project-twin");
  writeFileSync(join(project, "run.command"), "echo no\n");
  link(join(project, "dist", "Thing.app"), "documents");
  link(join(project, "documents"), "chain");
  link(join(project, "src"), "sources");
  link(join(root, "outside", "Other.app"), "outside-app");
  link(join(root, "outside"), "outside-folder");
  link(join(root, "project-twin"), "twin");
  link(join(root, "never-there"), "broken");
  symlinkSync(join(project, "run.command"), join(project, "notes"), "file");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { ran = []; });

/** The route, with a boundary that checks only the path as WRITTEN when `lax`:
 *  the route must not lean on the boundary having followed the link. */
async function ask(path: string, action: string | undefined, platform: NodeJS.Platform = "darwin", lax = false): Promise<number> {
  const inside = (p: string) => {
    const written = resolve(p);
    if (lax) return isInsideDir(written, project) ? written : null;
    try { return isInsideDir(realpathSync(written), project) ? written : null; } catch { return null; }
  };
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
  const router = createFilesRouter({
    json,
    readJSON: (req: Request) => req.json(),
    errorResponse: (status: number, error: string) => json({ error }, status),
    resolveProjectPath: inside,
  } as never, {
    platform,
    run: (command) => { ran.push(command); return { exited: Promise.resolve(0), exitCode: 0, stderr: null }; },
  });
  const url = new URL("http://x/api/files/reveal");
  const res = await router(new Request(url, { method: "POST", body: JSON.stringify({ path, action }) }), url, url.pathname, "POST");
  return res!.status;
}

describe("macOS: what «Apri cartella» may open", () => {
  test("an ordinary folder is opened, by its real path", async () => {
    expect(await ask(join(project, "src"), "open")).toBe(200);
    expect(await ask(join(project, "sources"), "open")).toBe(200);
    expect(await ask(join(project, ".config"), "open")).toBe(200);
    expect(ran).toEqual([["open", join(project, "src")], ["open", join(project, "src")], ["open", join(project, ".config")]]);
  });

  for (const name of ["documents", "chain"]) {
    test(`a link to an application (${name}) is shown where the application is, never opened`, async () => {
      expect(await ask(join(project, name), "open")).toBe(200);
      expect(ran).toEqual([["open", "-R", join(project, "dist", "Thing.app")]]);
    });
  }

  for (const ext of NAMED) {
    test(`.${ext} is shown, never opened`, async () => {
      expect(await ask(join(project, "named", `x.${ext}`), "open")).toBe(200);
      expect(ran).toEqual([["open", "-R", join(project, "named", `x.${ext}`)]]);
    });
  }

  test("a package with an extension nobody listed, or with none, is shown", async () => {
    await ask(join(project, "Thing.inventata"), "open");
    await ask(join(project, "Bare"), "open");
    expect(ran).toEqual([["open", "-R", join(project, "Thing.inventata")], ["open", "-R", join(project, "Bare")]]);
  });

  test("an ordinary folder with a dot in its name cannot be told from a package: shown", async () => {
    expect(await ask(join(project, "sito.armonia.io"), "open")).toBe(200);
    expect(ran).toEqual([["open", "-R", join(project, "sito.armonia.io")]]);
    // What is inside it opens as usual: only the last name counts.
    ran = [];
    await ask(join(project, "sito.armonia.io", "pages"), "open");
    expect(ran).toEqual([["open", join(project, "sito.armonia.io", "pages")]]);
  });
});

describe("what is refused, with nothing started", () => {
  for (const lax of [false, true]) {
    for (const name of ["outside-app", "outside-folder", "twin"]) {
      for (const action of ["open", "reveal"]) {
        test(`${name}, ${action}${lax ? ", even if the boundary read only the written path" : ""}`, async () => {
          expect(await ask(join(project, name), action, "darwin", lax)).toBe(400);
          expect(ran).toEqual([]);
        });
      }
    }
    test(`a broken link${lax ? ", even if the boundary let it through" : ""}`, async () => {
      for (const action of ["open", "reveal"]) expect(await ask(join(project, "broken"), action, "darwin", lax)).toBeGreaterThanOrEqual(400);
      expect(ran).toEqual([]);
    });
  }

  for (const platform of ["darwin", "win32", "linux"] as const) {
    test(`a file, or a link to one, is never opened on ${platform}`, async () => {
      expect(await ask(join(project, "run.command"), "open", platform)).toBe(400);
      expect(await ask(join(project, "notes"), "open", platform)).toBe(400);
      expect(ran).toEqual([]);
    });
  }

  test("an action nobody defined", async () => {
    expect(await ask(join(project, "src"), "exec")).toBe(400);
    expect(ran).toEqual([]);
  });
});

describe("a file is only shown", () => {
  test("macOS selects the real file; no action means show", async () => {
    await ask(join(project, "notes"), "reveal");
    await ask(join(project, "run.command"), undefined);
    expect(ran).toEqual([["open", "-R", join(project, "run.command")], ["open", "-R", join(project, "run.command")]]);
  });

  test("Windows selects it, Linux opens the folder that holds it", async () => {
    await ask(join(project, "run.command"), "reveal", "win32");
    await ask(join(project, "run.command"), "reveal", "linux");
    expect(ran).toEqual([["explorer.exe", `/select,${join(project, "run.command")}`], ["xdg-open", project]]);
  });
});

describe("Windows and Linux", () => {
  test("Explorer opens a plain folder and selects anything else", () => {
    expect(fileManagerCommand("open", "C:\\p\\src", "win32", true)).toEqual(["explorer.exe", "C:\\p\\src"]);
    // A folder can carry a shell class in its name, and Explorer follows it.
    expect(fileManagerCommand("open", "C:\\p\\x.{21EC2020-3AEA-1069-A2DD-08002B30309D}", "win32", false))
      .toEqual(["explorer.exe", "/select,C:\\p\\x.{21EC2020-3AEA-1069-A2DD-08002B30309D}"]);
  });

  test("Explorer reads a comma as the end of the path: nothing is asked of it", () => {
    expect(fileManagerCommand("open", "C:\\p\\a,b", "win32", true)).toBeNull();
    expect(fileManagerCommand("reveal", "C:\\p\\a,b", "win32", false)).toBeNull();
  });

  test("xdg-open is only ever given a folder", () => {
    expect(fileManagerCommand("open", "/p/src", "linux", true)).toEqual(["xdg-open", "/p/src"]);
    expect(fileManagerCommand("open", "/p/x.desktop", "linux", false)).toEqual(["xdg-open", "/p"]);
    expect(fileManagerCommand("reveal", "/p/x.desktop", "linux", false)).toEqual(["xdg-open", "/p"]);
  });

  test("a folder with a marker its system acts on is not plain", () => {
    for (const marker of ["desktop.ini", "AppRun"]) {
      folder(root, `with-${marker.length}`);
      writeFileSync(join(root, `with-${marker.length}`, marker), "");
      expect(isPlainFolder(join(root, `with-${marker.length}`))).toBe(false);
    }
    expect(isPlainFolder(join(root, "never-there"))).toBe(false);
  });
});

test("Explorer's exit code 1 is not a failure, a deadline is", () => {
  expect(fileManagerFailed(1, "win32")).toBe(false);
  expect(fileManagerFailed(null, "win32")).toBe(true);
  expect(fileManagerFailed(1, "darwin")).toBe(true);
  expect(fileManagerFailed(0, "linux")).toBe(false);
});
