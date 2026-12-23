/**
 * The system file manager of the machine the server runs on, one command per
 * platform (FILE-03, PROJECT folder menu).
 *
 * `reveal` selects the item inside its parent folder; `open` shows what a folder
 * contains. Linux has no portable "select", so a reveal there opens the parent.
 */
import { dirname } from "path";

export type FileManagerAction = "reveal" | "open";

/** Folders macOS treats as one item: `open` on them RUNS or loads them. */
const MAC_BUNDLE = /\.(app|bundle|framework|pkg|plugin|prefpane|workflow|xcodeproj|xcworkspace)$/i;

export function fileManagerCommand(
  action: FileManagerAction,
  path: string,
  platform: NodeJS.Platform,
): string[] {
  if (platform === "darwin") {
    return action === "reveal" || MAC_BUNDLE.test(path) ? ["open", "-R", path] : ["open", path];
  }
  if (platform === "win32") {
    return action === "reveal" ? ["explorer.exe", `/select,${path}`] : ["explorer.exe", path];
  }
  return ["xdg-open", action === "reveal" ? dirname(path) : path];
}

/** Explorer exits 1 even when the window opened, so its exit code says nothing. */
export function fileManagerFailed(exitCode: number | null, platform: NodeJS.Platform): boolean {
  if (platform === "win32") return exitCode === null;
  return exitCode !== 0;
}
