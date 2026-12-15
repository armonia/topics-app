#!/usr/bin/env bun
/**
 * "AM I THE PRIMARY?" IS ANSWERED IN ONE PLACE: `getPrimaryRole()`.
 *
 * The role lives in `server/lib/primary-role.ts`. A second reader of the same
 * facts (the role table, `primaryMachineId`, the lease, the state file) can
 * disagree with it, and that is how two machines end up both believing they
 * run the channels.
 *
 * It reads the TypeScript syntax tree, not lines: comments never count, and a
 * string is judged by its whole static text (concatenations and template
 * pieces joined, quotes and brackets dropped, whitespace collapsed), so SQL on
 * two lines or a path built from pieces reads the same as written in one go.
 *
 * WHAT THIS GATE REJECTS, outside the allowed files of each rule:
 *   a) a string that names the role table (any SQL on it, any quoting).
 *   b) any read of `primaryMachineId`: property, bracket access, destructuring.
 *      The few files that read it as data (`DATA_READERS`) may pass it on, but
 *      never compare it (`==`, `!=`, `===`, `!==`, `switch`), directly or
 *      through a local name bound from it.
 *   c) a direct lease read: `getPrimaryLease`, `mayRunChannels`,
 *      `checkEffect` (any access, so an alias counts), `remainingMs(`.
 *   d) the role state file: a string naming it (whole or in pieces), or
 *      `PRIMARY_STATE_FILE`.
 *   e) a second role: `createPrimaryRole(` / `initPrimaryRole(` outside the
 *      role, the boot and the two probes that build one on a throwaway copy.
 * Use `getPrimaryRole().isPrimary()` / `isThisServerPrimary()` for the
 * decision, `getPrimaryRole().state()|epoch()|channel()` for the data.
 *
 * WHAT IT CANNOT SEE: a value computed at runtime (a table name read from a
 * file, a key built by a function). Tests, test support, fixtures and
 * migrations (`.sql`, not scanned) are out of scope.
 *
 * Run: `bun run check:primary-role`  (exit 1 listing each `file:line  text`)
 *      `bun run scripts/check-primary-role-reads.ts path/to/file.ts …`  (scan those)
 */
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
const ROLE = "server/lib/primary-role.ts";
const BOOT = "server/boot/core.ts";
const PROBES = ["scripts/primary-switch-probe.ts", "scripts/probe-claim-loss.ts"];

const D_ALLOWED = new Set([ROLE, BOOT, "server/lib/primary-switch.ts", "server/lib/primary-switch-markers.ts", ...PROBES]);
const E_ALLOWED = new Set([ROLE, BOOT, ...PROBES]);
/** Files that read the chosen machine as data (headers, a manifest field), never to decide. */
const DATA_READERS = new Set(["server/lib/primary-boot-hold.ts", "server/lib/primary-claim.ts"]);

const FIELD = "primaryMachineId";
const LEASE_READS = new Set(["getPrimaryLease", "mayRunChannels", "checkEffect", "remainingMs"]);
const TABLE = /\bprimary_state\b/i;
const STATE_FILE = /primary-state\b/i;
/** Cheap prefilter: a file with none of these words cannot hit any rule worth parsing for. */
const MAYBE = /primary|machineid|mayRunChannels|checkEffect|remainingMs/i;

const MESSAGES: Record<string, string> = {
  a: "the role table named outside primary-role.ts: use getPrimaryRole().state()|epoch()|channel()",
  b: "primaryMachineId read outside primary-role.ts: use getPrimaryRole().isPrimary() / isThisServerPrimary(), or state() as data in an allowed reader",
  "b-compare": "primaryMachineId compared: the decision is getPrimaryRole().isPrimary() / isThisServerPrimary()",
  c: "direct lease read: use getPrimaryRole().isPrimary() / isThisServerPrimary()",
  d: "role state file touched outside its owners: use getPrimaryRole().state()|epoch()|channel()",
  e: "a second primary role built outside primary-role.ts and the boot: use getPrimaryRole()",
};

export interface Hit {
  file: string;
  line: number;
  text: string;
  rule: string;
  message: string;
}

function isOutOfScope(rel: string): boolean {
  // `migrations-embedded.ts` is generated from the `.sql` files, which are out of scope too.
  return /\.test\.ts$|-test-support\.ts$|\.fixture\.ts$/.test(rel) || rel.startsWith("server/db/migrations/") || rel === "server/db/migrations-embedded.ts";
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isStringish(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isStringish(node.expression);
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (isStringish(node.left) || isStringish(node.right));
}

/** The text a string expression is made of; a non-static piece becomes a space. */
function staticText(node: ts.Node): string {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticText(node.expression);
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => (isStringish(s.expression) ? staticText(s.expression) : " ") + s.literal.text).join("");
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return staticText(node.left) + staticText(node.right);
  return " ";
}

function normalize(text: string): string {
  return text.replace(/["'`[\]]/g, "").replace(/\s+/g, " ");
}

/** `x.primaryMachineId`, `x?.primaryMachineId`, `x["primaryMachineId"]`. */
function isFieldAccess(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === FIELD;
  if (ts.isElementAccessExpression(node)) return isStringish(node.argumentExpression) && normalize(staticText(node.argumentExpression)).trim() === FIELD;
  return false;
}

/** A destructuring of the field: `{ primaryMachineId }` or `{ primaryMachineId: alias }`, also with a quoted key. */
function isFieldBinding(node: ts.Node): node is ts.BindingElement {
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return false;
  const key = node.propertyName ?? node.name;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return key.text === FIELD;
  if (ts.isComputedPropertyName(key)) return isStringish(key.expression) && normalize(staticText(key.expression)).trim() === FIELD;
  return false;
}

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n)) n = n.expression;
  return n;
}

/** `remainingMs` is also a plain field elsewhere (countdowns): only a call to it is a lease read. */
function leaseMember(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node) && LEASE_READS.has(node.name.text)) {
    if (node.name.text !== "remainingMs") return node.name.text;
    return node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node ? node.name.text : null;
  }
  if (ts.isElementAccessExpression(node) && isStringish(node.argumentExpression)) {
    const key = normalize(staticText(node.argumentExpression)).trim();
    if (LEASE_READS.has(key)) return key;
  }
  if (ts.isIdentifier(node) && node.text === "getPrimaryLease") return node.text;
  return null;
}

/** Every role read in `source` that `file` (repo-relative) is not allowed to make. */
export function findRoleReads(file: string, source: string): Hit[] {
  if (!MAYBE.test(source)) return [];
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = source.split("\n");
  const hits: Hit[] = [];
  const seen = new Set<string>();
  const hit = (node: ts.Node, rule: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const reported = rule.replace("-compare", "");
    // Keyed on the reported rule: a compared field outside the data readers is one "b", not two.
    const key = `${reported}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ file, line, text: (lines[line - 1] ?? "").trim(), rule: reported, message: MESSAGES[rule]! });
  };

  const isRole = file === ROLE;
  const isDataReader = DATA_READERS.has(file);
  // Local names bound from the field in this file: comparing them is comparing the field.
  const aliases = new Set<string>();
  const mentionsField = (expr: ts.Expression): boolean => {
    const n = unwrap(expr);
    return isFieldAccess(n) || (ts.isIdentifier(n) && aliases.has(n.text));
  };

  const collect = (node: ts.Node): void => {
    if (isFieldBinding(node) && ts.isIdentifier(node.name)) aliases.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isFieldAccess(unwrap(node.initializer))) aliases.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  if (!isRole) collect(sf);

  const visit = (node: ts.Node): void => {
    if (isStringish(node) && !(node.parent && isStringish(node.parent) && !ts.isTemplateSpan(node.parent))) {
      const text = normalize(staticText(node));
      if (!isRole && TABLE.test(text)) hit(node, "a");
      if (!D_ALLOWED.has(file) && STATE_FILE.test(text)) hit(node, "d");
    }
    if (ts.isIdentifier(node) && node.text === "PRIMARY_STATE_FILE" && !D_ALLOWED.has(file)) hit(node, "d");
    if (!isRole) {
      if (isFieldAccess(node) || isFieldBinding(node)) {
        if (!isDataReader) hit(node, "b");
      }
      if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind) && (mentionsField(node.left) || mentionsField(node.right))) hit(node, "b-compare");
      if (ts.isSwitchStatement(node) && mentionsField(node.expression)) hit(node, "b-compare");
      if (ts.isCaseClause(node) && mentionsField(node.expression)) hit(node, "b-compare");
    }
    const member = leaseMember(node);
    if (member && !(isRole || /^server\/lib\/primary-lease[^/]*\.ts$/.test(file))) {
      // The declaration of a method with that name is not a read of the lease.
      if (!(ts.isIdentifier(node) && node.parent && (ts.isFunctionDeclaration(node.parent) || ts.isMethodDeclaration(node.parent)))) hit(node, "c");
    }
    if (ts.isCallExpression(node) && !E_ALLOWED.has(file)) {
      const callee = unwrap(node.expression);
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (name === "createPrimaryRole" || name === "initPrimaryRole") hit(node, "e");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits.sort((x, y) => x.line - y.line || x.rule.localeCompare(y.rule));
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
