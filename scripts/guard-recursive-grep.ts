// PreToolUse hook for the Bash tool: refuses a recursive grep over a folder bigger than 1 GB.
// Wire it in the agent CLI settings as a command hook: `bun run scripts/guard-recursive-grep.ts`.
// Reads the hook JSON on stdin. Exit 2 (stderr shown to the agent) = refused, 0 = allowed.
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { resolve } from "node:path"

export const LIMIT_BYTES = 1024 ** 3
const RECURSIVE = /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive)$/

/** Directories a recursive grep in `command` would walk (cwd when none is named). */
export function recursiveSearchTargets(command: string, cwd: string): string[] {
  const out: string[] = []
  for (const segment of command.split(/&&|\|\||[;|\n]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    const at = tokens.findIndex((t) => /(^|\/)(grep|egrep|fgrep)$/.test(t))
    if (at < 0) continue
    const args = tokens.slice(at + 1)
    if (!args.some((a) => RECURSIVE.test(a))) continue
    const positional = args.filter((a) => !a.startsWith("-")).map((a) => a.replace(/^["']|["']$/g, ""))
    const paths = positional.slice(1) // the first positional is the pattern
    const home = homedir()
    const expand = (p: string) => resolve(cwd, p.replace(/^~(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home))
    out.push(...(paths.length ? paths.map(expand) : [resolve(cwd)]))
  }
  return out
}

function sizeBytes(dir: string): number {
  const r = spawnSync("du", ["-sk", dir], { encoding: "utf8", timeout: 5000 })
  // A walk too slow to measure in 5 s is by definition too big to grep blindly.
  if (r.error || r.status === null) return Infinity
  const kb = Number.parseInt(r.stdout.split(/\s+/)[0] ?? "", 10)
  return Number.isFinite(kb) ? kb * 1024 : 0
}

// `size` is injectable so the test does not depend on how big the machine's home folder is
// (a CI runner's home can be under 1 GB, which made the refusal case pass or fail by runner).
export function verdict(command: string, cwd: string, size: (dir: string) => number = sizeBytes): string | null {
  for (const dir of recursiveSearchTargets(command, cwd)) {
    if (size(dir) > LIMIT_BYTES) {
      return `Recursive grep refused: ${dir} is over 1 GB. Run \`memrecall "<topic>"\` once and read the cards it returns; if it finds nothing, go on without searching further.`
    }
  }
  return null
}

if (import.meta.main) {
  const input = JSON.parse(await Bun.stdin.text()) as { tool_input?: { command?: string }; cwd?: string }
  const message = verdict(input.tool_input?.command ?? "", input.cwd ?? process.cwd())
  if (message) {
    console.error(message)
    process.exit(2)
  }
}
