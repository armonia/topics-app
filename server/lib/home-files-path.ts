/**
 * The boundary of the home files, and the moves that never overwrite.
 *
 * It is NOT the project boundary (47 callers that write and delete) and shares
 * nothing with it: widening that one would have handed the home folder to every
 * route of the project, and to the agents behind them.
 *
 * Every answer is about the REAL path and is worked out again at every call:
 * nothing here is cached, because a folder can become a link between two calls.
 */
import {
  closeSync, constants, copyFileSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isInsideDir } from "./path-containment";
import { realPathForNewEntry } from "./real-path";
import { isTopicsSecretPath } from "./topics-secret-path";

export type HomeFileCode =
  | "outside_home" | "not_found" | "exists" | "macos_permission" | "no_access" | "secret_file" | "changed_on_disk"
  | "too_large" | "not_text" | "not_a_file" | "not_a_folder" | "into_itself" | "other_disk" | "bad_name" | "trash_refused" | "failed";

export class HomeFileError extends Error {
  constructor(readonly code: HomeFileCode, readonly detail?: string) { super(detail ? `${code}: ${detail}` : code); }
}

/** What the disk answered, in the words of this module. */
export function asHomeFileError(error: unknown, platform: NodeJS.Platform = process.platform): HomeFileError {
  if (error instanceof HomeFileError) return error;
  const systemCode = (error as NodeJS.ErrnoException)?.code;
  switch (systemCode) {
    case "ENOENT": return new HomeFileError("not_found");
    case "EEXIST": case "ENOTEMPTY": return new HomeFileError("exists");
    // macOS answers EPERM when its privacy settings refuse, EACCES when the file's own mode does.
    case "EPERM": return new HomeFileError(platform === "darwin" ? "macos_permission" : "no_access");
    case "EACCES": return new HomeFileError("no_access");
    case "EXDEV": return new HomeFileError("other_disk");
    case "ENOTDIR": return new HomeFileError("not_a_folder");
    case "EISDIR": return new HomeFileError("not_a_file");
    case "ENAMETOOLONG": return new HomeFileError("bad_name");
    default: return new HomeFileError("failed", systemCode);
  }
}

function lexical(input: unknown): string {
  if (typeof input !== "string" || input.includes("\0") || !isAbsolute(input)) throw new HomeFileError("outside_home");
  return resolve(input);
}

/** The real path of something that exists, inside the home folder. Links are followed, then judged. */
export function realInHome(home: string, input: unknown): string {
  const wanted = lexical(input);
  const root = realpathSync(home);
  const real = realPathForNewEntry(wanted);
  if (real === null) {
    // A link that leads nowhere: say so, but only for a place inside.
    if (!isInsideDir(wanted, root) && !isInsideDir(wanted, resolve(home))) throw new HomeFileError("outside_home");
    realpathSync(wanted);
    throw new HomeFileError("not_found");
  }
  if (!isInsideDir(real, root)) throw new HomeFileError("outside_home");
  statSync(real);
  return real;
}

/**
 * The place of an entry, for what acts on the entry ITSELF (rename, move, Trash,
 * create): the folder is resolved, the name is not, so a link is moved as a link
 * and what it leads to is never touched. The home folder is not an entry of itself.
 */
export function entryInHome(home: string, input: unknown): string {
  const wanted = lexical(input);
  const root = realpathSync(home);
  const name = basename(wanted);
  const folder = realPathForNewEntry(dirname(wanted));
  if (!name || folder === null || !isInsideDir(folder, root)) throw new HomeFileError("outside_home");
  const entry = join(folder, name);
  if (entry === root || !isInsideDir(entry, root)) throw new HomeFileError("outside_home");
  return entry;
}

/** Folders whose every file is a key or a session. */
const SECRET_FOLDERS = new Set([
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".topics-secrets", ".1password", "keychains", "keyrings",
]);
const SECRET_NAMES = new Set([
  ".netrc", "_netrc", ".pgpass", ".npmrc", ".pypirc", ".git-credentials", ".credentials.json", "auth.json", "credentials",
  "daemon-state.json", "hook-token", "logins.json", "key4.db", "cookies", "login data",
]);
const SECRET_SHAPE = /^\.env(\..+)?$|\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|keychain|keychain-db|ovpn|mobileconfig|asc|gpg)$|^id_(rsa|dsa|ecdsa|ed25519)|(^|[._-])(secrets?|credentials?|tokens?|passwords?)([._-]|$)|_history$/i;
const PUBLIC_SHAPE = /^\.env\.(example|sample|template)$|\.pub$/i;
/** Names that only describe a secret: source files and notes about tokens are read all day. */
const SOURCE_SHAPE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|swift|java|kt|c|h|cpp|css|scss|html|md|mdx|vue|svelte|sql|png|jpe?g|svg|pdf)$/i;

/**
 * May this hold a key, a password or a session? Such a file is listed like any
 * other and its content waits for a gesture. It is a list of shapes, so it can
 * miss one: it protects from a preview on the screen, it is not the boundary.
 */
export function isSecretFile(home: string, path: string): boolean {
  return isInSecretFolder(home, path) || isSecretName(basename(path));
}

/** `path` is one of the folders of keys, or is inside one. */
export function isInSecretFolder(home: string, path: string): boolean {
  return relative(home, path).split(sep).some((part) => SECRET_FOLDERS.has(part.toLowerCase()));
}

export function isSecretName(name: string): boolean {
  if (PUBLIC_SHAPE.test(name)) return false;
  if (SECRET_NAMES.has(name.toLowerCase())) return true;
  return SECRET_SHAPE.test(name) && !SOURCE_SHAPE.test(name);
}

/** Judged by the name asked for AND by the file it really is: a link with an innocent name is no way in. */
export function requireNoSecret(home: string, input: string, real: string, confirmed: boolean): void {
  if (isTopicsSecretPath(real) || isTopicsSecretPath(input)) throw new HomeFileError("secret_file");
  if (confirmed) return;
  if (isSecretFile(realpathSync(home), real) || isSecretFile(home, resolve(input))) throw new HomeFileError("secret_file");
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
/** A pipe with nobody writing would hold `open` for ever. */
const NO_WAIT = constants.O_NONBLOCK ?? 0;

/** Opens the real file and checks, with it open, that the name asked for still leads to it. */
function openChecked(home: string, input: string, real: string, flags: number): { fd: number; stat: Stats } {
  const fd = openSync(real, flags | NO_FOLLOW | NO_WAIT);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new HomeFileError("not_a_file");
    const now = statSync(realInHome(home, input));
    if (now.ino !== stat.ino || now.dev !== stat.dev) throw new HomeFileError("changed_on_disk");
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

const versionOf = (stat: Stats): string => `${stat.ino}-${stat.mtimeMs}-${stat.size}`;

/** The bytes of a file, whole, up to `max`. */
export function readHomeBytes(home: string, input: string, real: string, max: number): { bytes: Uint8Array; version: string } {
  const { fd, stat } = openChecked(home, input, real, constants.O_RDONLY);
  try {
    if (stat.size > max) throw new HomeFileError("too_large");
    return { bytes: readFileSync(fd), version: versionOf(stat) };
  } finally { closeSync(fd); }
}

/** Only what comes back identical when saved: another encoding opened as UTF-8 would be ruined by the first save. */
export function asText(bytes: Uint8Array): string {
  if (bytes.subarray(0, 8192).includes(0)) throw new HomeFileError("not_text");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { throw new HomeFileError("not_text"); }
}

/** Saves over the version that was read, in place: tags, permissions and links of the file stay. */
export function writeHomeText(home: string, input: string, real: string, text: string, version: string): string {
  const { fd, stat } = openChecked(home, input, real, constants.O_RDWR);
  try {
    if (versionOf(stat) !== version) throw new HomeFileError("changed_on_disk");
    const bytes = Buffer.from(text, "utf8");
    let at = 0;
    while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at, at);
    ftruncateSync(fd, bytes.length);
    return versionOf(fstatSync(fd));
  } finally { closeSync(fd); }
}

const present = (path: string): Stats | null => lstatSync(path, { throwIfNoEntry: false }) ?? null;

/** The same entry under another spelling (`a.txt` to `A.txt`) on a disk that ignores case. */
function isRespelling(from: string, to: string): boolean {
  if (from === to || dirname(from) !== dirname(to) || basename(from).toLowerCase() !== basename(to).toLowerCase()) return false;
  const a = present(from);
  const b = present(to);
  return !!a && !!b && a.ino === b.ino && a.dev === b.dev;
}

/**
 * Moves without ever covering what is there. `rename` replaces the destination in
 * silence, and a check before it leaves a gap, so the free name is TAKEN first
 * with an empty entry only we can have made (the disk refuses a taken name), and
 * the rename lands on that.
 */
export function moveIfFree(from: string, to: string): void {
  try {
    const source = lstatSync(from);
    if (from === to) throw new HomeFileError("exists");
    if (source.isDirectory() && isInsideDir(to, from)) throw new HomeFileError("into_itself");
    if (isRespelling(from, to)) return renameSync(from, to);
    if (source.isDirectory() && process.platform === "win32") {
      // Windows refuses by itself to rename a folder onto anything that exists.
      if (present(to)) throw new HomeFileError("exists");
      return renameSync(from, to);
    }
    if (source.isDirectory()) mkdirSync(to); else closeSync(openSync(to, "wx"));
    try {
      renameSync(from, to);
    } catch (error) {
      if (source.isDirectory()) rmdirSync(to); else unlinkSync(to);
      throw error;
    }
  } catch (error) { throw asHomeFileError(error); }
}

/** A new empty file or folder; a taken name is refused by the disk. */
export function createEntry(path: string, kind: "file" | "folder"): void {
  if (kind === "folder") mkdirSync(path); else closeSync(openSync(path, "wx"));
}

/** Copies one entry that is not a folder. Links stay links. */
export function copyEntry(from: string, to: string): void {
  const source = lstatSync(from);
  if (source.isSymbolicLink()) return symlinkSync(readlinkSync(from), to);
  if (!source.isFile()) throw new HomeFileError("not_a_file");
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
}
