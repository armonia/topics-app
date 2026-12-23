/**
 * A `git push` that forces, deletes or mirrors: it rewrites what others may have
 * on the remote, and nothing brings it back. The rm guard hands every command it
 * finds in a line to this file, as the parser read it: behind `sudo`, inside
 * `sh -c`, `$(…)` or a heredoc, with a line break between the words.
 *
 * `native/turn-host/src/push_guard.rs` is the same rule for the Rust turn host:
 * the two are compared in `turn-host-guards-contract.test.ts`.
 */
import { basename } from "path";

export const REASON_PUSH = "git push che forza o cancella rami remoti";

/** git's own options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);
/** Long options in any abbreviation git accepts: `--mir` is `--mirror`. */
const FORCE_OPTION = /^--(force|m|de|pru)/;
/** `-f` or `-d` in a cluster; what follows an `o` is that option's value. */
const FORCE_CLUSTER = /^-[^-o]*[fd]/;

export function rewritesRemote(words: string[]): boolean {
  return words.some((word, at) => {
    if (!/^git(\.exe)?$/.test(basename(word))) return false;
    let i = at + 1;
    while (words[i]?.startsWith("-")) i += GIT_VALUE_OPTIONS.has(words[i]!) ? 2 : 1;
    return words[i] === "push" && words.slice(i + 1).some((w) => /^[+:]/.test(w) || FORCE_OPTION.test(w) || FORCE_CLUSTER.test(w));
  });
}
