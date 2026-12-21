#!/usr/bin/env bun
/**
 * One round of the supervision loop. Reads findings (JSON array) from a file or stdin, keeps
 * the loop state in a JSON file, prints each action as one JSON line for the caller to apply.
 * Every round, dry or not, writes `<state.json>.beat`,
 * which `offload:broker dms` watches.
 * Usage: bun scripts/maintainer.ts <state.json> [findings.json] [--dry]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cureCommand, emptyState, processFindings, type Action, type Finding } from "./maintainer-core";

const args = process.argv.slice(2).filter((a) => a !== "--dry");
const dry = process.argv.includes("--dry");
const [statePath, findingsPath] = args;
if (!statePath) {
  console.error("usage: maintainer.ts <state.json> [findings.json] [--dry]");
  process.exit(2);
}
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : emptyState();
const findings: Finding[] = JSON.parse(findingsPath ? readFileSync(findingsPath, "utf8") : await Bun.stdin.text());
const act = (a: Action) => {
  const c = a.kind === "cure" ? cureCommand(a.cure, a.target) : null;
  console.log(JSON.stringify(c && a.kind === "cure" ? { ...a, ...c } : a));
};
processFindings(findings, state, Math.floor(Date.now() / 1000), act, dry);
if (!dry) writeFileSync(statePath, JSON.stringify(state));
writeFileSync(`${statePath}.beat`, String(Date.now()));
