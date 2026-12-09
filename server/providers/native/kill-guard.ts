/**
 * Refuses `pkill`/`pgrep`/`killall` with options written AFTER the pattern.
 *
 * Why: on macOS these tools use getopt without argument reordering, so from
 * the first word that is not an option onward EVERYTHING is a pattern, `-P`
 * and `1` included. `pkill -f foo -P 1` loses its parent filter and the
 * pattern `1` matches every process with a 1 in its arguments: an agent once
 * killed unrelated system services this way. The CLI agents are covered by an
 * external hook; this is the same check for the native engine's own `bash`.
 *
 * It is a net against a mistake, not a shell parser: quoted words are
 * tokenised, wrappers (`sudo`, `env`, `xargs`...) are skipped, and anything
 * it cannot read is let through.
 */

const KILLERS = new Set(["pkill", "pgrep", "killall"]);
// Options that take an argument, from each tool's getopt string.
const ARG_OPTS: Record<string, string> = { pkill: "FGPUcgtu", pgrep: "FGPUcdgtu", killall: "cjtu" };
const WRAPPERS = new Set(["sudo", "doas", "env", "xargs", "timeout", "nice", "nohup", "command", "exec", "time", "setsid"]);

function tokenize(segment: string): string[] {
  const out: string[] = [];
  for (const m of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

/** Why `segment` must be refused, or null. */
function checkSegment(segment: string): string | null {
  const words = tokenize(segment);
  let i = 0;
  while (i < words.length && (/^\w+=/.test(words[i]!) || WRAPPERS.has(words[i]!.split("/").pop()!) || (i > 0 && words[i]!.startsWith("-") && WRAPPERS.has(words[i - 1]!)))) i++;
  const name = words[i]?.split("/").pop();
  if (!name || !KILLERS.has(name)) return null;
  const withArg = ARG_OPTS[name]!;
  let patternSeen = false;
  for (let j = i + 1; j < words.length; j++) {
    const w = words[j]!;
    if (w === "--") {
      patternSeen = true;
      continue;
    }
    if (w.startsWith("-") && w.length > 1) {
      if (patternSeen) return `${name}: option ${w} after the pattern`;
      // A letter that takes an argument consumes the rest of the cluster, or the next word when it ends it.
      const letters = w.slice(1);
      const k = [...letters].findIndex((c) => withArg.includes(c));
      if (k === letters.length - 1) j++;
      continue;
    }
    patternSeen = true;
  }
  return null;
}

export function killGuardReason(command: string): string | null {
  // `$(...)` and backticks run too: lift their bodies into their own segments.
  const flat = command.replace(/\$\(|`|\)/g, ";");
  for (const seg of flat.split(/[;&|\n]+/)) {
    const hit = checkSegment(seg);
    if (hit) {
      return (
        `Comando bloccato (${hit}): su macOS pkill, pgrep e killall non riordinano le opzioni, ` +
        `quindi tutto ciò che segue il primo pattern diventa un pattern e il filtro sparisce, ` +
        `uccidendo processi altrui. Scrivi prima tutte le opzioni, poi il pattern: pkill -f -P 1 ... non "pkill pattern -P 1".`
      );
    }
  }
  return null;
}
