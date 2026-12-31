/**
 * What the home files ask of the operating system: the Trash, the search index,
 * the thumbnails, the settings panel. One port, so that a test can never open a
 * window, or throw a file away, on the machine it runs on.
 *
 * No command here starts an application on a file: `open` is reached only through
 * `fileManagerCommand` (which selects) and with one of the fixed addresses below.
 */
import { existsSync } from "node:fs";
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { homeDir } from "./broad-cwd";
import { SPAWN_TIMEOUT, spawnBounded } from "../../scripts/lib/git/bounded-spawn";
import { moveToTrash, type TrashResult } from "../../scripts/lib/git/trash";

export interface HomeFilesSystem {
  platform: NodeJS.Platform;
  /** Resolves with where the item went, when the system says so. */
  trash(path: string): Promise<TrashResult>;
  run(command: string[]): Promise<{ code: number | null; stdout: string }>;
  /** A PNG of what the file looks like, or null where the system draws none. */
  thumbnail(real: string, size: number): Promise<Uint8Array | null>;
}

/** The two panels of macOS a refusal can depend on. */
export const PERMISSION_PANELS: Record<string, string> = {
  files: "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
  disk: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
};

/**
 * The names the index knows that contain `q`, as a Spotlight query. Everything
 * the query language gives a meaning to is escaped: `q` is only ever a name.
 */
export function spotlightQuery(q: string): string {
  return `kMDItemFSName == "*${q.replace(/[\\"*'?]/g, (c) => `\\${c}`)}*"cd`;
}

const MAC_TRASH = "/usr/bin/trash";

/** Asked off the loop: in a folder macOS guards even this can wait for an answer. */
const gone = (path: string): Promise<boolean> => access(path).then(() => false, () => true);

async function run(command: string[], timeoutMs: number = SPAWN_TIMEOUT.query): Promise<{ code: number | null; stdout: string }> {
  const child = spawnBounded(command, { stdout: "pipe", stderr: "ignore", timeoutMs });
  const stdout = await new Response(child.stdout).text();
  return { code: await child.exited, stdout };
}

/** `trash -v` answers `# Moved "<from>" to "<to>"`: the only way to know where the undo starts from. */
export function trashedTo(output: string, from: string): string | null {
  const head = `Moved "${from}" to "`;
  const at = output.indexOf(head);
  if (at < 0) return null;
  const rest = output.slice(at + head.length);
  const end = rest.lastIndexOf('"');
  return end > 0 ? rest.slice(0, end) : null;
}

/** The path travels in the environment, so no name can be read as a piece of the script. */
const RECYCLE = "$p=$env:TOPICS_RECYCLE; Add-Type -AssemblyName Microsoft.VisualBasic; $f=[Microsoft.VisualBasic.FileIO.FileSystem]; if (Test-Path -LiteralPath $p -PathType Container) { $f::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') } else { $f::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }";

async function recycle(path: string): Promise<TrashResult> {
  const child = spawnBounded(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", RECYCLE], {
    stdout: "ignore", stderr: "pipe", timeoutMs: SPAWN_TIMEOUT.write, env: { ...process.env, TOPICS_RECYCLE: path },
  });
  const err = await new Response(child.stderr).text();
  const code = await child.exited;
  return code === 0 && await gone(path) ? { ok: true, via: "system" } : { ok: false, error: err.trim() || `Recycle Bin ${code}` };
}

async function trash(path: string): Promise<TrashResult> {
  if (process.platform === "win32") return recycle(path);
  // On Linux by hand, with its `.trashinfo`: `gio trash` does not say where the item went, and the undo needs it.
  if (process.platform !== "darwin") return moveToTrash(path, { system: false });
  // The system's Trash is the account's: with HOME pointed at another folder (a test server) it is not ours to fill.
  if (!existsSync(MAC_TRASH) || homeDir() !== userInfo().homedir) return moveToTrash(path, { system: false });
  const child = spawnBounded([MAC_TRASH, "-v", path], { stdout: "pipe", stderr: "pipe", timeoutMs: SPAWN_TIMEOUT.write });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  if (code !== 0 || !(await gone(path))) return { ok: false, error: err.trim() || `trash ${code}` };
  const target = trashedTo(out + err, path);
  return { ok: true, via: "system", ...(target ? { target } : {}) };
}

/** Quick Look draws documents, photos and videos without opening their applications. */
async function thumbnail(real: string, size: number): Promise<Uint8Array | null> {
  if (process.platform !== "darwin") return null;
  const dir = await mkdtemp(join(tmpdir(), "topics-thumb-"));
  try {
    const { code } = await run(["/usr/bin/qlmanage", "-t", "-s", String(size), "-o", dir, real], 8_000);
    const png = code === 0 ? (await readdir(dir)).find((name) => name.endsWith(".png")) : undefined;
    return png ? await readFile(join(dir, png)) : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const HOME_FILES_SYSTEM: HomeFilesSystem = { platform: process.platform, trash, run: (command) => run(command), thumbnail };
