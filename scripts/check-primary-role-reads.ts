#!/usr/bin/env bun
/**
 * "AM I THE PRIMARY?" IS ANSWERED IN ONE PLACE: `getPrimaryRole()`.
 *
 * The role lives in `server/lib/primary-role.ts`. A second reader of the same
 * facts (the `primary_state` table, `primaryMachineId`, the lease, the state
 * file) can disagree with it, and that is how two machines end up both
 * believing they run the channels.
 *
 * WHAT THIS GATE REJECTS, outside the allowed files of each rule:
 *   a) SQL on `primary_state` (FROM / UPDATE / INTO).
 *   b) a comparison of `primaryMachineId` with anything (`===`, `!==`, `==`, `!=`).
 *   c) a direct lease read: `getPrimaryLease(`, `.mayRunChannels(`,
 *      `.checkEffect(`, `.remainingMs(`.
 *   d) the role state file: `primary-state.json` or `PRIMARY_STATE_FILE`.
 * Use `getPrimaryRole().isPrimary()` / `isThisServerPrimary()` for the
 * decision, `getPrimaryRole().state()|epoch()|channel()` for the data.
 *
 * WHAT IT CANNOT SEE: a read through an alias (`const id = s.primaryMachineId;
 * if (id === me)`), a query built from string pieces, or a path assembled at
 * runtime. Those stay a review matter. Comment lines, tests, test support,
 * fixtures and migrations (`.sql`, not scanned) are out of scope.
 *
 * Run: `bun run check:primary-role`  (exit 1 listing each `file:line  text`)
 *      `bun run scripts/check-primary-role-reads.ts path/to/file.ts …`  (scan those)
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..");
const ROLE = "server/lib/primary-role.ts";

const D_ALLOWED = new Set([
  ROLE,
  "server/lib/primary-switch.ts",
  "server/lib/primary-switch-markers.ts",
  "server/boot/core.ts",
  "scripts/primary-switch-probe.ts",
  "scripts/probe-claim-loss.ts",
]);

interface Rule {
  id: string;
  pattern: RegExp;
  allowed: (rel: string) => boolean;
  message: string;
}

const RULES: Rule[] = [
  {
    id: "a",
    pattern: /\b(FROM|UPDATE|INTO)\s+primary_state\b/i,
    allowed: (rel) => rel === ROLE,
    message: "SQL on primary_state outside primary-role.ts: use getPrimaryRole().state()|epoch()|channel()",
  },
  {
    id: "b",
    pattern: /primaryMachineId\s*[!=]==|[!=]==\s*[\w.?!()]*primaryMachineId\b/,
    allowed: (rel) => rel === ROLE,
    message: "primaryMachineId compared outside primary-role.ts: use getPrimaryRole().isPrimary() / isThisServerPrimary()",
  },
  {
    id: "c",
    pattern: /\bgetPrimaryLease\s*\(|\.(mayRunChannels|checkEffect|remainingMs)\s*\(/,
    allowed: (rel) => rel === ROLE || /^server\/lib\/primary-lease[^/]*\.ts$/.test(rel),
    message: "direct lease read: use getPrimaryRole().isPrimary() / isThisServerPrimary()",
  },
  {
    id: "d",
    pattern: /primary-state\.json|\bPRIMARY_STATE_FILE\b/,
    allowed: (rel) => D_ALLOWED.has(rel),
    message: "role state file touched outside its owners: use getPrimaryRole().state()|epoch()|channel()",
  },
];

export interface Hit {
  file: string;
  line: number;
  text: string;
  rule: string;
  message: string;
}

function isOutOfScope(rel: string): boolean {
  return /\.test\.ts$|-test-support\.ts$|\.fixture\.ts$/.test(rel) || rel.startsWith("server/db/migrations/");
}

function isComment(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

/** Every role read in `source` that `file` (repo-relative) is not allowed to make. */
export function findRoleReads(file: string, source: string): Hit[] {
  const hits: Hit[] = [];
  source.split("\n").forEach((text, i) => {
    if (isComment(text)) return;
    for (const r of RULES) {
      if (!r.allowed(file) && r.pattern.test(text)) {
        hits.push({ file, line: i + 1, text: text.trim(), rule: r.id, message: r.message });
      }
    }
  });
  return hits;
}

function listSources(): string[] {
  const out: string[] = [];
  for (const rel of new Glob("{server,scripts,shared}/**/*.ts").scanSync({ cwd: ROOT })) {
    if (!isOutOfScope(rel)) out.push(rel);
  }
  return out.sort();
}

export function main(): number {
  const args = process.argv.slice(2);
  const files = args.length
    ? args.map((p) => relative(ROOT, resolve(process.cwd(), p))).filter((rel) => !isOutOfScope(rel))
    : listSources();
  const hits: Hit[] = [];
  for (const rel of files) {
    const abs = resolve(ROOT, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    hits.push(...findRoleReads(rel, readFileSync(abs, "utf8")));
  }
  if (hits.length === 0) {
    console.log(`check:primary-role: ok, the role is read only through getPrimaryRole() (${files.length} files)`);
    return 0;
  }
  console.error(`check:primary-role: ${hits.length} read(s) of the primary role outside getPrimaryRole():`);
  for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.text}\n      [${h.rule}] ${h.message}`);
  return 1;
}

if (import.meta.main) process.exit(main());
