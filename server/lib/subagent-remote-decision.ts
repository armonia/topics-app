/**
 * THE DECISION, not the wiring (openspec/changes/sottoagenti-nodo, trace 1).
 *
 * A `spawn_agent` child today always opens on this machine. Before any run
 * can move to a paired node, something has to say whether THIS spawn may:
 * this is that something, a pure function with no fs/db/process access of
 * its own. The caller resolves the inputs (is `cwd` a git working tree? is a
 * mac-only resource alive?) and wires the "yes" branch to an actual remote
 * run in a later trace.
 *
 * THE THREE RULES, in the order they are checked:
 *  1. An explicit `runtime: "claude-code"` always stays here: it opens a PTY
 *     on THIS machine (`childRuntimeFor` in `native-subagents.ts`), and a node
 *     has no CLI road for it yet.
 *  2. A live mac-only resource the child would need — the same reasons a
 *     card's `stayLocal` protects (`task-shapes.ts`: local processes, Jarvis,
 *     sessions, macOS itself), plus the GitHub CLI's login — keeps the child
 *     here too: a node has none of those to hand it. These are read off words of
 *     the prompt, so an explicit `machine: "node"` wins over them, except over a
 *     `gh` command, which fails on a node whoever asked for it.
 *  3. Otherwise: a git working tree (GitHub origin or a plain local repo)
 *     can go remote, because a node can clone and push to it. Anything else
 *     — no `.git` at all — cannot: there is nothing for a node to check out.
 */

/**
 * A live resource only this machine has, the same ones `stayLocal` names on a
 * card, plus `"gh"`: the GitHub CLI's login is a local credential on whatever
 * machine ran `gh auth login`, never carried in the child's bundle (that is
 * git history and the working tree, not `~/.config/gh`), and Topics has no
 * way to ask a node whether its own `gh` is logged in the way it does for a
 * node's coding-model catalog (`nodeModels`). A child that reads CI or a PR
 * through `gh` on a node without that login gets nothing to read and reports
 * back empty, the same shape as the other three (SUBAGENT-28, 19/11: two
 * children of the same chain lost a turn each to this).
 */
export type MacOnlyResource = "macos" | "browser" | "session" | "jarvis" | "gh";

export interface RemoteSpawnRequest {
  /** The runtime the caller asked for (`body.runtime` on `/agents/spawn`); undefined = no preference. */
  runtime?: "topics" | "claude-code" | null;
  /** Whether `cwd` is a git working tree (`.git` present), GitHub-hosted or purely local — both count. */
  isGitRepo: boolean;
  /** A mac-only resource this spawn would need alive, if any; null/undefined = none. */
  macOnlyResource?: MacOnlyResource | null;
  /** The text of the prompt that `macOnlyResource` was read from, quoted in the reason. */
  macOnlyWord?: string | null;
  /** Explicit constraint of the caller: "local" pins the child here, "node" asks for a node. */
  machine?: "local" | "node" | null;
  /** Why `cwd` or the prompt belongs to this machine's own places (see `localPlaceOf`); null/undefined = no such tie. */
  localPlace?: string | null;
}

export interface RemoteSpawnDecision {
  remote: boolean;
  reason: string;
}

const MAC_ONLY_RESOURCE_LABEL: Readonly<Record<MacOnlyResource, string>> = {
  macos: "macOS itself",
  browser: "a live browser pane",
  session: "a live session",
  jarvis: "Jarvis, which only runs here",
  gh: "the GitHub CLI's login, a local credential no node is known to share",
};

/**
 * Whether a `spawn_agent` child may run on a paired node instead of here, and
 * why. See the module doc for the three rules and their order.
 */
export function decideRemoteSpawn(request: RemoteSpawnRequest): RemoteSpawnDecision {
  if (request.runtime === "claude-code") {
    return { remote: false, reason: "runtime \"claude-code\" opens a PTY on this machine: no CLI road on a node yet" };
  }
  if (request.machine === "local") {
    return { remote: false, reason: "the caller pinned the child to this machine" };
  }
  if (request.macOnlyResource && (request.machine !== "node" || request.macOnlyResource === "gh")) {
    const word = request.macOnlyWord ? ` (the prompt says "${request.macOnlyWord}")` : "";
    return {
      remote: false,
      reason: `needs ${MAC_ONLY_RESOURCE_LABEL[request.macOnlyResource]}, the same reason a card's stayLocal keeps it here${word}`,
    };
  }
  // Without an explicit "node", a place that only exists on this machine keeps the child here.
  if (request.machine !== "node" && request.localPlace) {
    return { remote: false, reason: `${request.localPlace}: a node does not have it` };
  }
  if (!request.isGitRepo) {
    return { remote: false, reason: "cwd is not a git repository: a node has nothing to clone or push" };
  }
  return { remote: true, reason: "cwd is a git repository (GitHub origin or local-only): a node can clone and push to it" };
}

const LOOPBACK = /\b127\.0\.0\.1\b|\blocalhost\b|\[::1\]/i;

/** Whether `child` is `root` or inside it (both absolute, already resolved). */
function isInside(child: string, root: string): boolean {
  const r = root.replace(/\/+$/, "");
  return !!r && (child === r || child.startsWith(`${r}/`));
}

/**
 * What ties a spawn to THIS machine without anyone saying so: a working directory that is the
 * server's own checkout, its data folder or a scratch folder, or a prompt that reads a service
 * on 127.0.0.1 (the live DB, logs and API of this server do not exist on a node).
 * `null` = nothing ties it. Pure: the caller hands over the folders.
 */
export function localPlaceOf(input: { cwd: string; prompt: string; ownCheckout: string; dataDirs: readonly string[]; scratchDirs: readonly string[] }): string | null {
  if (isInside(input.cwd, input.ownCheckout)) return "cwd is this server's own checkout";
  if (input.dataDirs.some((d) => isInside(input.cwd, d))) return "cwd is inside this machine's data folder";
  if (input.scratchDirs.some((d) => isInside(input.cwd, d))) return "cwd is a scratch folder of this machine";
  if (LOOPBACK.test(input.prompt)) return "the prompt names 127.0.0.1, a service of this machine";
  return null;
}

/** A port written in words or after a host: it is a service listening on this machine. */
const PORT = /\b(?:port|porta)\s+\d{2,5}\b|(?:^|[\s(`'"]):\d{4,5}\b/i;

/** Paths that only resolve on this Mac, whatever the folders handed over (`~/` and `/Users/` are `macOnlyMatch`'s). */
const MAC_PATH = /\$(?:HOME|\{HOME\})\/|(?<![\w.-])(?:\/Volumes|(?:\/private)?\/var\/folders)\//;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Nothing that would make a match the tail of a longer path (`/backup/Users/…`, `file:///…`). */
const PATH_START = "(?<![\\w.~}/-])";
/** The checkout's own name ends here: not `<cwd>-old` nor `<cwd>.bak`. */
const PATH_END = "(?![\\w-]|\\.[\\w-])";

/** The ways a mandate writes the parent's checkout: absolute and, under the home folder, `~` or `$HOME`. */
function checkoutForms(cwd: string, home: string): string[] {
  const root = cwd.replace(/\/+$/, "");
  if (!root) return [];
  if (!home || !root.startsWith(`${home}/`)) return [root];
  const tail = root.slice(home.length);
  return [root, `~${tail}`, `$HOME${tail}`, `\${HOME}${tail}`];
}

/** Punctuation, markdown and a `:line:column` that may follow a path in prose. */
const PATH_TRAILER = /(?::\d+|#L\d+(?:-L?\d+)?|[.,;:!?)\]}*])+$/;

/**
 * Each place a mandate cites a path of the parent's checkout: as written, and what it may name
 * relative to the checkout ("" = the checkout itself), with and without what trails it.
 */
export function checkoutMentions(prompt: string, cwd: string, home: string): { written: string; candidates: string[] }[] {
  const forms = checkoutForms(cwd, home);
  if (!forms.length) return [];
  const mention = new RegExp(`${PATH_START}(?:${forms.map(escapeRe).join("|")})${PATH_END}(/[^\\s\`'"<>|]*)?`, "g");
  return [...prompt.matchAll(mention)].map((m) => {
    const tail = (m[1] ?? "").slice(1);
    const bare = tail.replace(PATH_TRAILER, "");
    return { written: m[0].replace(PATH_TRAILER, ""), candidates: [...new Set([tail, bare])] };
  });
}

/**
 * The mandate as it is SENT to a node: the parent's own checkout written as relative paths,
 * since an absolute path of this machine would not exist there. It does not say whether the
 * child may leave: a gitignored file reads as relative too (`uncarriedMention` answers that).
 */
export function relativeToCheckout(prompt: string, cwd: string, home: string): string {
  let out = prompt;
  for (const form of checkoutForms(cwd, home)) {
    const at = `${PATH_START}${escapeRe(form)}`;
    out = out
      .replace(new RegExp(`${at}/(?=[^\\s\`'")])`, "g"), "")
      // Before a full stop "." would read as "..", the folder above.
      .replace(new RegExp(`${at}/?${PATH_END}(?=\\.)`, "g"), "./")
      .replace(new RegExp(`${at}/?${PATH_END}`, "g"), ".");
  }
  return out;
}

/**
 * The port or the folder of this machine a mandate names, when only the MANDATE is asked:
 * the case of a child this machine cannot start now (SUBAGENT-42), where its working
 * directory no longer matters because the node gets a copy of it. `null` = nothing named.
 * Apps of this machine are `macOnlyMatchOf`'s question.
 */
export function mandateTieOf(mandate: string, ownDirs: readonly string[]): string | null {
  if (LOOPBACK.test(mandate)) return "the prompt names 127.0.0.1, a service of this machine";
  if (PORT.test(mandate)) return "the prompt names a port of this machine";
  if (MAC_PATH.test(mandate)) return "the prompt names a folder of this machine";
  for (const dir of ownDirs) {
    const root = dir.replace(/\/+$/, "");
    if (root && new RegExp(`(?<![\\w.-])${escapeRe(root)}(?![\\w.-])`).test(mandate)) return `the prompt names ${root}, a folder of this machine`;
  }
  return null;
}

/** Words of this machine's browser work: its panes (`open_browser_pane` included), its sessions, its browsers. */
export const BROWSER_WORK = /\bbrowser\b|\bplaywright\b|\bchrome\b|\bsafari\b|\bscreenshot\b|\b\w*browser_\w+|\brequest_login\b/i;

/** Work Playwright does with its own headless browsers: a node that has them can do it. */
const HEADLESS_WORK = /\bplaywright[ -]browsers?\b|\bbrowsers? (?:di|of) playwright\b|\bheadless[ -](?:browser|chromium)\b|\b(?:browser|chromium)[ -]headless\b|\bplaywright\b/gi;

/** A signed-in session: a node's headless browser does not have it. */
const LOGIN_WORK = /\blog(?:ged)?[ -]?in\b|\bloggat[oaie]\b/i;

// Imperative and infinitive forms only: "il bottone non apre il browser" describes a bug. allow-italian: the words a mandate is written with
const VERB = "(?:usare|usate|aprire|aprite|lanciare|lanciate|eseguire|eseguite|avviare|avviate|toccare|toccate|use|using|open|opening|launch|launching|run|running|start|starting|take|taking|fare|fate|scattare|touch)";
const DENY = `(?:nessun[oa']?|niente|senza|vietat[oaie]|mai|no|never|without|(?:non|don't|do not|must not|mustn't)\\s+(?:si\\s+)?${VERB})`;
/** What may sit in a prohibition's list before the word: "mai vitest o playwright". */
const LISTED = "(?:vitest|playwright|tsc|build|test|e2e|typecheck|lint|server|browser|chrome|safari|screenshot|headless|push|commit|gh|deploy|install)";
/** The text before a word ends in a prohibition that governs it. */
const DENIED_BEFORE = new RegExp(
  `(?<![\\w-])${DENY}(?:\\s+${VERB})?(?:\\s+(?:il|lo|la|i|le|gli|un|una|uno|the|a|an|any|alcun[oa]?))*(?:\\s+${LISTED}(?:\\s*[,/]|\\s+(?:o|e|né|or|and|nor)(?=\\s)))*\\s+[\`'"*]*$`,
  "i",
);
/** "Nessun browser tranne …" permits something: not read as a prohibition. allow-italian: the words a mandate is written with */
const EXCEPTION = /\b(?:tranne|salvo|eccetto|a parte|se non|ma|però|except|unless|but|other than)\b/i;
const CLAUSE_END = /[.;:!?()\n](?=\s|$)|\n/;

/** `text` with every match of `words` that a prohibition governs blanked out. */
function withoutDenied(text: string, words: RegExp): string {
  return text.replace(new RegExp(words.source, "gi"), (word: string, ...rest: unknown[]) => {
    const at = rest.at(-2) as number;
    const before = text.slice(0, at).split(CLAUSE_END).at(-1) ?? "";
    const after = text.slice(at + word.length).split(CLAUSE_END)[0] ?? "";
    return DENIED_BEFORE.test(before) && !EXCEPTION.test(after) ? " " : word;
  });
}

/**
 * The browser words of a mandate, asked only when this machine is full (SUBAGENT-42): `holds`
 * is the word that keeps the child here, `playwright` the headless work that lets it leave
 * only for a node with Playwright's browsers. A forbidden word counts for neither, and in
 * doubt the word holds.
 */
export function readBrowserWords(text: string): { holds: string | null; playwright: string | null } {
  let playwright: string | null = null;
  const rest = withoutDenied(text, BROWSER_WORK_OR_HEADLESS).replace(HEADLESS_WORK, (word) => {
    playwright ??= word;
    return " ";
  });
  let holds = BROWSER_WORK.exec(rest)?.[0] ?? null;
  if (!holds && playwright) holds = LOGIN_WORK.exec(withoutDenied(text, LOGIN_WORK))?.[0] ?? null;
  return { holds, playwright };
}

/** Longer phrases first, so a prohibition takes "headless browser" whole. */
const BROWSER_WORK_OR_HEADLESS = new RegExp(`${HEADLESS_WORK.source}|${BROWSER_WORK.source}`, "i");
