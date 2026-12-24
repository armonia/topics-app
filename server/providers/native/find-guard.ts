/** Reading a `find` command line for what it deletes: its starting folders, `-delete` and `-exec … rm`. */

import { basename } from "path";

export type FindPlan = {
  /** Indexes of the starting folders in `values`; empty means the current folder. */
  roots: number[];
  /** `-H`, `-L` or `-follow`: a starting folder that is a link is walked through. */
  follow: boolean;
  /** `-L` or `-follow`: every link in the tree is walked through. */
  followAll: boolean;
  /** `-delete`, or an `-exec` that runs rm on what was found. */
  deletes: boolean;
  /** Every delete comes after an `-empty` that nothing can bypass: only empty files and folders go. */
  onlyEmpty: boolean;
  /** Indexes of the operands an `-exec rm` names besides `{}`, and whether one holds `{}` inside a word. */
  extras: number[];
  embedded: boolean;
  execdir: boolean;
  /** The git, mv and ln each `-exec` runs: the index of the command word and the end of its words. */
  runs: { at: number; end: number }[];
};

const EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** Commands an `-exec` runs that lose or move work without being rm. */
const EFFECTS = new Set(["git", "mv", "ln"]);
/** Commands that run the command named among their arguments. */
export const LAUNCHERS = new Set([
  "sudo", "doas", "env", "nohup", "nice", "ionice", "timeout", "gtimeout", "xargs", "find", "parallel",
  "command", "builtin", "exec", "stdbuf", "setsid", "caffeinate", "taskpolicy", "chrt", "flock", "unbuffer", "watch",
]);

export function readFind(values: (string | null)[], texts: string[]): FindPlan {
  const plan: FindPlan = { roots: [], follow: false, followAll: false, deletes: false, onlyEmpty: false, extras: [], embedded: false, execdir: false, runs: [] };
  let i = 0;
  for (; i < values.length; i++) {
    const v = values[i] ?? "";
    if (v === "-L") plan.follow = plan.followAll = true;
    else if (v === "-H") plan.follow = true;
    else if (v === "-D") i++;
    else if (v !== "-P" && !/^-O\d*$/.test(v)) break;
  }
  for (; i < values.length; i++) {
    const v = values[i] ?? texts[i]!;
    if ((v.length > 1 && v.startsWith("-")) || v === "(" || v === "!" || v === ")" || v === ",") break;
    plan.roots.push(i);
  }
  let empty = false;
  let bypass = false;
  let unguarded = false;
  for (; i < values.length; i++) {
    const v = values[i];
    if (v === "-o" || v === "-or" || v === "!" || v === "-not" || v === ",") bypass = true;
    else if (v === "-empty") empty = true;
    else if (v === "-follow") plan.follow = plan.followAll = true;
    else if (v === "-delete") { plan.deletes = true; unguarded ||= !empty; }
    else if (v && EXEC.has(v)) {
      let end = i + 1;
      while (end < values.length && values[end] !== ";" && !(values[end] === "+" && values[end - 1] === "{}")) end++;
      let at = i + 1;
      if (LAUNCHERS.has(basename(values[at] ?? ""))) {
        while (at < end && basename(values[at] ?? "") !== "rm" && !EFFECTS.has(basename(values[at] ?? ""))) at++;
      }
      if (at < end && EFFECTS.has(basename(values[at] ?? ""))) plan.runs.push({ at, end });
      if (at < end && basename(values[at] ?? "") === "rm") {
        plan.deletes = true;
        unguarded ||= !empty;
        plan.execdir ||= v.endsWith("dir");
        for (let k = at + 1; k < end; k++) {
          const word = values[k];
          if (word === "{}" || word?.startsWith("-")) continue;
          if (word?.includes("{}")) plan.embedded = true;
          else plan.extras.push(k);
        }
      }
      i = end;
    }
  }
  plan.onlyEmpty = plan.deletes && !unguarded && !bypass;
  return plan;
}
