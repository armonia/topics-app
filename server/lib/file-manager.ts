/**
 * The system file manager of the machine the server runs on (FILE-03, FILE-31).
 *
 * `reveal` selects the item inside its parent folder; `open` shows what a folder
 * contains. Linux has no portable "select", so a reveal there opens the parent.
 *
 * NOTHING HERE MAY START ANYTHING. `open` on a macOS package launches it, and a
 * package is a folder, so the question "is it a folder?" does not protect. Two
 * rules do:
 * 1. the path judged and passed on is the REAL one (`realTarget`): a link called
 *    "documents" that leads to an application is that application;
 * 2. only a folder known to be ordinary is opened (`isPlainFolder`). Any other
 *    is shown in its parent, which starts nothing.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type FileManagerAction = "reveal" | "open";

/** Packages known by name. An addition, not the rule: any app installed on the
 *  machine can register one more, so `isPlainFolder` does not depend on it. */
const PACKAGE = /\.(app|appex|bundle|framework|pkg|mpkg|plugin|prefpane|saver|action|workflow|service|component|kext|qlgenerator|mdimporter|wdgt|xcodeproj|xcworkspace|sparsebundle)$/i;

/** What makes a folder more than a folder: a macOS package without an
 *  extension, an Explorer shell folder, a Linux application folder. */
const MARKERS = ["Contents", "desktop.ini", "AppRun"];

/**
 * The real path behind `path`, or `null` when there is none or it leaves the
 * project. `within` is asked again on the REAL path: the answer it gave for the
 * written one says nothing about where a link leads.
 */
export function realTarget(path: string, within: (path: string) => string | null): string | null {
  try {
    const real = realpathSync(path);
    return within(real) === null ? null : real;
  } catch {
    return null;
  }
}

/**
 * Is this REAL path a folder that is certainly just a folder?
 *
 * A dot after the first letter is enough to say no: it may be an extension, and
 * which ones are packages (or, for Explorer, `Name.{CLSID}` shell folders)
 * depends on what is installed. `sito.armonia.io` pays for that by being
 * selected in its parent instead of opened.
 */
export function isPlainFolder(real: string): boolean {
  try {
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  const name = basename(real);
  if (name.slice(1).includes(".") || PACKAGE.test(name)) return false;
  return !MARKERS.some((marker) => existsSync(join(real, marker)));
}

/** The command, or `null` when this system cannot be asked safely. `real` and
 *  `plain` come from the two functions above. */
export function fileManagerCommand(
  action: FileManagerAction,
  real: string,
  platform: NodeJS.Platform,
  plain: boolean,
): string[] | null {
  const open = action === "open" && plain;
  if (platform === "darwin") return open ? ["open", real] : ["open", "-R", real];
  if (platform === "win32") {
    // Explorer splits its argument at commas: what follows would be read as
    // another instruction, not as the rest of the name.
    if (real.includes(",")) return null;
    return open ? ["explorer.exe", real] : ["explorer.exe", `/select,${real}`];
  }
  return ["xdg-open", open ? real : dirname(real)];
}

/** Explorer exits 1 even when the window opened, so its exit code says nothing. */
export function fileManagerFailed(exitCode: number | null, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return exitCode === null;
  return exitCode !== 0;
}
