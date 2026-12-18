#!/usr/bin/env bun
/**
 * Opens one board card per line of a section of a proposals file (nightly
 * reflection follow-up):
 *   bun scripts/proposal-cards.ts <file> --section "Findings" --board <boardId> [--prefix p] [--dry-run]
 * Line shape and idempotency: see server/lib/proposal-cards.ts. Talks to the
 * local server with its own token.
 */
import { readFileSync } from "node:fs";
import { parseProposalSection } from "../server/lib/proposal-cards";
import { readState } from "../server/services/daemon-state";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1]!.startsWith("--") && args[i - 1] !== "--dry-run"));
const section = flag("--section");
const board = flag("--board");
const prefix = flag("--prefix") ?? "proposal";
if (!file || !section || !board) {
  console.error("usage: proposal-cards.ts <file> --section <heading> --board <boardId> [--prefix p] [--dry-run]");
  process.exit(2);
}

const cards = parseProposalSection(readFileSync(file, "utf8"), section);
if (args.includes("--dry-run")) {
  for (const c of cards) console.log(`${prefix}-${c.key}\t${c.title}`);
  process.exit(0);
}
const state = readState();
const port = state?.port ?? Number(process.env.PORT ?? 3333);
let failed = 0;
for (const c of cards) {
  const res = await fetch(`https://127.0.0.1:${port}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(state?.token ? { authorization: `Bearer ${state.token}` } : {}) },
    body: JSON.stringify({ board_id: board, text: c.title, description: c.detail, idempotency_key: `${prefix}-${c.key}` }),
    tls: { rejectUnauthorized: false },
  } as RequestInit);
  // 409 = the same finding is already open: that is the idempotent outcome, not a failure.
  if (!res.ok && res.status !== 409) failed++;
  console.log(`${res.status} ${prefix}-${c.key}`);
}
process.exit(failed ? 1 : 0);
