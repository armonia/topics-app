/**
 * Which paths a read may open without the permission reviewer's model.
 *
 * A shell read opens only what really lies (links followed) in the agent's own
 * folder or in /tmp, and has no name of a secret. The CLI's own read tools may
 * also open one named file elsewhere, except secrets and the home's state files.
 */
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { homeDir } from "./broad-cwd";
import { isInsideDir } from "./path-containment";
import { isTopicsSecretPath, TOPICS_SECRET_FOLDER } from "./topics-secret-path";

/** One component of a path that says it holds a secret. A false match costs a model call, nothing else. */
const SECRET_NAME = new RegExp(
  [
    String.raw`\.env|\.key|key.*\.json$|token|secret|credential|passw|keychain`,
    String.raw`^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$`,
    String.raw`^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)`,
    String.raw`^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$`,
  ].join("|"),
  "i",
);
/** Files of the home that hold the server's or the shell's state, relative to it. */
export const HOME_STATE = /^\/(\.topics-server-env|\.topics\/[^/]*\.json|\.(zshenv|zshrc|zprofile|zlogin|profile|bashrc|bash_profile)$|\.ssh|\.config\/stripe\/|\.claude\/\.credentials)/;

export const namesSecret = (path: string): boolean => path.split(/[\\/]/).some((name) => SECRET_NAME.test(name));

export function realPath(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

/** `path` below `root` ("" for the root itself), or null when it lies elsewhere. */
export const below = (path: string, root: string): string | null => (path === root || path.startsWith(root + sep) ? path.slice(root.length) : null);

/** Whether an existing path really lies in the agent's folder or in /tmp, with no secret in its name, as written and as it is. */
export function opensOwnPath(path: string, agentFolder: string | null, onlyFiles: boolean): boolean {
  const real = realPath(path);
  if (real === null) return false;
  const places = [agentFolder, "/tmp"].flatMap((p) => (p ? [{ written: p, real: realPath(p) }] : []));
  const inside = places.map((p) => (p.real === null ? null : below(real, p.real))).find((rest) => rest !== null);
  const written = places.map((p) => below(path, p.written) ?? below(path, p.real ?? p.written)).find((rest) => rest !== null) ?? path;
  // The whole path, not only the part below: the agent's folder may be inside one of Topics' own.
  return inside !== undefined && inside !== null && !isTopicsSecretPath(real) && !namesSecret(inside) && !namesSecret(written) && (!onlyFiles || statSync(real).isFile());
}

/** A `glob` of the Grep tool that can only match source files: a pattern on a name also opens hidden files. */
const SOURCE_GLOB = /^([\w-][\w.-]*\/|\*{1,2}\/)*\*?[\w.-]*\.(\{(ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1)(,(ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1))*\}|ts|tsx|js|jsx|mjs|cjs|rs|css|html|md|sql|sh|py|ps1)$/;

/** Whether a search that starts in `folder` goes through the texts Topics keeps of the person's files. */
function searchMeetsKeptTexts(folder: string): boolean {
  const home = realPath(homeDir()) ?? homeDir();
  return isInsideDir(join(home, ".topics", "unfinished-saves", TOPICS_SECRET_FOLDER), folder);
}

/** Whether a call of the CLI's own read tools opens, or may open, something the reviewer has to see. */
export function readToolNeedsReview(tool: string, input: Record<string, unknown>, agentFolder?: string | null): boolean {
  const text = (key: string): string | null => (typeof input[key] === "string" && input[key] !== "" ? (input[key] as string) : null);
  if (tool === "Glob" && namesSecret(text("pattern") ?? "")) return true;
  const glob = text("glob");
  if (tool === "Grep" && glob !== null && (!SOURCE_GLOB.test(glob) || namesSecret(glob))) return true;

  const home = realPath(homedir()) ?? homedir();
  const root = agentFolder ? realPath(agentFolder) ?? resolve(agentFolder) : null;
  // A search that names no folder starts in the agent's own, and opens hidden files too. The kept texts have no
  // extension, so a glob that got this far cannot match them.
  if (tool === "Grep" && glob === null && text("path") === null && (root === null || searchMeetsKeptTexts(root) || isTopicsSecretPath(root))) return true;
  return [text("file_path"), text("notebook_path"), text("path")].some((given) => {
    if (given === null) return false;
    const path = resolve(agentFolder ?? sep, given.trim().replace(/^~(?=\/|$)/, homedir()));
    const real = realPath(path);
    const own = root === null ? null : below(real ?? path, root);
    // A search over a folder elsewhere opens files nobody named.
    if (tool === "Grep" && own === null && (real === null || statSync(real).isDirectory())) return true;
    if (tool === "Grep" && glob === null && searchMeetsKeptTexts(real ?? path)) return true;
    return [path, real ?? path].some((p) => {
      const inOwn = (root === null ? null : below(p, root)) ?? (agentFolder ? below(p, resolve(agentFolder)) : null);
      return isTopicsSecretPath(p) || namesSecret(inOwn ?? p) || HOME_STATE.test(below(p, home) ?? below(p, homedir()) ?? "");
    });
  });
}
