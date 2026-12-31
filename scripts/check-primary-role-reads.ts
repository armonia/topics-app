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
 *   b) any read of `primaryMachineId`: property, bracket access, destructuring,
 *      or the key written as a string anywhere (`Reflect.get(s, "…")`).
 *      The few files that read it as data (`DATA_READERS`) may pass it on, but
 *      never compare it (`==`, `!=`, `===`, `!==`, `switch`), directly, through
 *      a local name bound from it or through a local function returning it,
 *      and never export a function or a value that IS the field (a getter the
 *      rest of the server would then compare). Passing it inside a bigger value
 *      (an object of headers, a manifest) is data and stays allowed.
 *   c) a direct lease read: `getPrimaryLease`, `mayRunChannels`,
 *      `checkEffect` (any access, so an alias counts), `remainingMs(`.
 *   d) the role state file: a string naming it (whole or in pieces), or
 *      `PRIMARY_STATE_FILE`.
 *   e) a second role: any reference to `createPrimaryRole` / `initPrimaryRole`
 *      (import, alias, call) outside the role, the boot and the two probes that
 *      build one on a throwaway copy. An import alias (`as make`) is followed.
 *   f) a second lease: any reference to `createPrimaryLeaseFromEnv`, or
 *      `new PrimaryLease(` / `PrimaryLease.fromTransfer(` (also through an
 *      import alias), outside the lease, its boot wiring and the claim.
 * Use `getPrimaryRole().isPrimary()` / `isThisServerPrimary()` for the
 * decision, `getPrimaryRole().state()|epoch()|channel()` for the data.
 *
 * DECLARED LIMITS. A static gate stops mistakes, not someone who goes around it
 * on purpose. It cannot see:
 *   - a name built at runtime: a template literal or a concatenation with a
 *     non-static piece, SQL joined from an array, a key returned by a function;
 *   - a file that contains none of "primary", "machineid" or the lease names
 *     (`MAYBE`, the prefilter that keeps the scan cheap);
 *   - a derived value that is reshaped before being exported (`String(id)`,
 *     `id.trim()`): only the field itself, `??`/`||`/`&&` and `? :` count.
 * Tests, test support, fixtures and migrations (`.sql`, not scanned) are out
 * of scope.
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
/** This gate names what it looks for. */
const GATE = "scripts/check-primary-role-reads.ts";

const D_ALLOWED = new Set([ROLE, BOOT, "server/lib/primary-switch.ts", "server/lib/primary-switch-markers.ts", ...PROBES]);
const E_ALLOWED = new Set([ROLE, BOOT, ...PROBES]);
/** Files that read the chosen machine as data (headers, a manifest field), never to decide. */
const DATA_READERS = new Set(["server/lib/primary-boot-hold.ts", "server/lib/primary-claim.ts"]);
/** The lease is built by its module, wired at boot, and handed over by a claim. */
const F_ALLOWED = new Set([
  BOOT, "server/lib/primary-lease.ts", "server/lib/primary-lease-wiring.ts", "server/lib/primary-lease-claim.ts",
]);
const ROLE_BUILDERS = new Set(["createPrimaryRole", "initPrimaryRole"]);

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
  "b-export": "primaryMachineId exported as a value of its own: callers would compare it, the decision is getPrimaryRole().isPrimary()",
  "b-key": "primaryMachineId written as a string key: read it only through getPrimaryRole().state() in an allowed reader",
  c: "direct lease read: use getPrimaryRole().isPrimary() / isThisServerPrimary()",
  d: "role state file touched outside its owners: use getPrimaryRole().state()|epoch()|channel()",
  e: "a second primary role built outside primary-role.ts and the boot: use getPrimaryRole()",
  f: "a second primary lease built outside the lease, its boot wiring and the claim: the role holds the only one",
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
  return /\.test\.ts$|-test-support\.ts$|\.fixture\.ts$/.test(rel) || rel.startsWith("runtime/db/migrations/") || rel === "server/db/migrations-embedded.ts";
}

const COMPARISONS = new Set([
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function isStringExpression(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isStringExpression(node.expression);
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (isStringExpression(node.left) || isStringExpression(node.right));
}

/** The text a string expression is made of; a non-static piece becomes a space. */
function staticText(node: ts.Node): string {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticText(node.expression);
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => (isStringExpression(s.expression) ? staticText(s.expression) : " ") + s.literal.text).join("");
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
  if (ts.isElementAccessExpression(node)) return isStringExpression(node.argumentExpression) && normalize(staticText(node.argumentExpression)).trim() === FIELD;
  return false;
}

/** A destructuring of the field: `{ primaryMachineId }` or `{ primaryMachineId: alias }`, also with a quoted key. */
function isFieldBinding(node: ts.Node): node is ts.BindingElement {
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent)) return false;
  const key = node.propertyName ?? node.name;
  if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return key.text === FIELD;
  if (ts.isComputedPropertyName(key)) return isStringExpression(key.expression) && normalize(staticText(key.expression)).trim() === FIELD;
  return false;
}

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
  return n;
}

/** A string whose whole static text is the field name: `"primaryMachineId"`, also in pieces. */
function isFieldKey(node: ts.Node): boolean {
  return isStringExpression(node) && normalize(staticText(node)).trim() === FIELD;
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

/** The expressions a function hands back: its expression body, or every `return` in its own body. */
function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const walk = (n: ts.Node): void => {
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    if (!ts.isFunctionLike(n)) ts.forEachChild(n, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

/** `remainingMs` is also a plain field elsewhere (countdowns): only a call to it is a lease read. */
function leaseMember(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node) && LEASE_READS.has(node.name.text)) {
    if (node.name.text !== "remainingMs") return node.name.text;
    return node.parent && ts.isCallExpression(node.parent) && node.parent.expression === node ? node.name.text : null;
  }
  if (ts.isElementAccessExpression(node) && isStringExpression(node.argumentExpression)) {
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
    const reported = rule.replace(/-(compare|export|key)$/, "");
    // Keyed on the reported rule: a compared field outside the data readers is one "b", not two.
    const key = `${reported}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ file, line, text: (lines[line - 1] ?? "").trim(), rule: reported, message: MESSAGES[rule]! });
  };

  const isRole = file === ROLE;
  const isDataReader = DATA_READERS.has(file);
  // Local names bound from the field in this file (comparing them is comparing the field),
  // and local functions that return it (comparing their call is comparing the field).
  const aliases = new Set<string>();
  const getters = new Set<string>();
  // Import aliases of the builders: `import { createPrimaryRole as make }` makes `make` a builder.
  const roleBuilders = new Set(ROLE_BUILDERS);
  const leaseClasses = new Set(["PrimaryLease"]);
  const leaseBuilders = new Set(["createPrimaryLeaseFromEnv"]);
  /** A read of the field itself: access, a call with the field as a string key, an alias, a getter call. */
  const mentionsField = (expr: ts.Expression): boolean => {
    const n = unwrap(expr);
    if (isFieldAccess(n) || (ts.isIdentifier(n) && aliases.has(n.text))) return true;
    if (ts.isCallExpression(n)) {
      const callee = unwrap(n.expression);
      if (ts.isIdentifier(callee) && getters.has(callee.text)) return true;
      if (n.arguments.some(isFieldKey)) return true;
    }
    return false;
  };
  /** An expression whose value IS the field: the field, or a pick among values one of which is. */
  const derivesField = (expr: ts.Expression): boolean => {
    const n = unwrap(expr);
    if (mentionsField(n)) return true;
    if (ts.isConditionalExpression(n)) return derivesField(n.whenTrue) || derivesField(n.whenFalse);
    if (ts.isBinaryExpression(n) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(n.operatorToken.kind)) {
      return derivesField(n.left) || derivesField(n.right);
    }
    return false;
  };
  const returnsField = (fn: ts.FunctionLikeDeclaration): boolean => returnedExpressions(fn).some(derivesField);
  /** The declarations in this file whose value IS the field, by name (functions and constants). */
  const derived = new Map<string, ts.Node>();

  const collect = (node: ts.Node): void => {
    if (isFieldBinding(node) && ts.isIdentifier(node.name) && !aliases.has(node.name.text)) {
      aliases.add(node.name.text);
      changed = true;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        if (returnsField(init) && !getters.has(node.name.text)) { getters.add(node.name.text); derived.set(node.name.text, node); changed = true; }
      } else if (derivesField(init) && !aliases.has(node.name.text)) {
        aliases.add(node.name.text); derived.set(node.name.text, node); changed = true;
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name && returnsField(node) && !getters.has(node.name.text)) {
      getters.add(node.name.text); derived.set(node.name.text, node); changed = true;
    }
    if (ts.isImportSpecifier(node) && node.propertyName) {
      const imported = node.propertyName.text;
      if (ROLE_BUILDERS.has(imported)) roleBuilders.add(node.name.text);
      if (imported === "PrimaryLease") leaseClasses.add(node.name.text);
      if (imported === "createPrimaryLeaseFromEnv") leaseBuilders.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  };
  // Until stable: a getter can return an alias bound below it, an alias can come from a getter.
  let changed = true;
  for (let round = 0; changed && round < 5 && !isRole; round++) {
    changed = false;
    collect(sf);
  }
  /** Names this file exports: `export function x`, `export const x`, `export { x }`, `export default x`. */
  const exportedNames = new Set<string>();
  if (isDataReader) {
    for (const statement of sf.statements) {
      if (ts.isExportDeclaration(statement) && !statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const el of statement.exportClause.elements) exportedNames.add((el.propertyName ?? el.name).text);
      }
      if (ts.isExportAssignment(statement)) {
        if (ts.isIdentifier(statement.expression)) exportedNames.add(statement.expression.text);
        else if (derivesField(statement.expression)) hit(statement, "b-export");
      }
    }
  }

  const visit = (node: ts.Node): void => {
    if (isStringExpression(node) && !(node.parent && isStringExpression(node.parent) && !ts.isTemplateSpan(node.parent))) {
      const text = normalize(staticText(node));
      if (!isRole && TABLE.test(text)) hit(node, "a");
      if (!D_ALLOWED.has(file) && STATE_FILE.test(text)) hit(node, "d");
    }
    if (ts.isIdentifier(node) && node.text === "PRIMARY_STATE_FILE" && !D_ALLOWED.has(file)) hit(node, "d");
    if (!isRole) {
      if (isFieldAccess(node) || isFieldBinding(node)) {
        if (!isDataReader) hit(node, "b");
      }
      if (isFieldKey(node) && !isDataReader && file !== GATE) hit(node, "b-key");
      if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind) && (mentionsField(node.left) || mentionsField(node.right))) hit(node, "b-compare");
      if (ts.isSwitchStatement(node) && mentionsField(node.expression)) hit(node, "b-compare");
      if (ts.isCaseClause(node) && mentionsField(node.expression)) hit(node, "b-compare");
    }
    const member = leaseMember(node);
    if (member && !(isRole || /^server\/lib\/primary-lease[^/]*\.ts$/.test(file))) {
      // The declaration of a method with that name is not a read of the lease.
      if (!(ts.isIdentifier(node) && node.parent && (ts.isFunctionDeclaration(node.parent) || ts.isMethodDeclaration(node.parent)))) hit(node, "c");
    }
    // Rule e: any reference to a role builder, so an import, an alias and a call all count.
    if (ts.isIdentifier(node) && roleBuilders.has(node.text) && !E_ALLOWED.has(file)) hit(node, "e");
    if (!F_ALLOWED.has(file)) {
      if (ts.isIdentifier(node) && leaseBuilders.has(node.text)) hit(node, "f");
      if (ts.isNewExpression(node)) {
        const created = unwrap(node.expression);
        if ((ts.isIdentifier(created) && leaseClasses.has(created.text)) || (ts.isPropertyAccessExpression(created) && created.name.text === "PrimaryLease")) hit(node, "f");
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "fromTransfer") {
          const owner = unwrap(callee.expression);
          if ((ts.isIdentifier(owner) && leaseClasses.has(owner.text)) || (ts.isPropertyAccessExpression(owner) && owner.name.text === "PrimaryLease")) hit(node, "f");
        }
      }
    }
    // A data reader may read the field, never hand it out as a value of its own.
    if (isDataReader) {
      const exportsDerived =
        ((ts.isFunctionDeclaration(node) && node.name) && hasExportModifier(node) && derived.get(node.name.text) === node) ||
        (ts.isVariableStatement(node) && hasExportModifier(node) && node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && derived.get(d.name.text) === d));
      if (exportsDerived) hit(node, "b-export");
      if (ts.isIdentifier(node) && exportedNames.has(node.text) && derived.get(node.text) && node.parent && ts.isExportSpecifier(node.parent)) hit(node, "b-export");
      if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression) && derived.has(node.expression.text)) hit(node, "b-export");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits.sort((x, y) => x.line - y.line || x.rule.localeCompare(y.rule));
}

function listSources(): string[] {
  const out: string[] = [];
  // Glob answers with backslashes on Windows; the allow lists are written with forward slashes
  for (const rel of Array.from(new Glob("{server,scripts,shared}/**/*.ts").scanSync({ cwd: ROOT })).map((p) => p.replaceAll("\\", "/"))) {
    if (!isOutOfScope(rel)) out.push(rel);
  }
  return out.sort();
}

export function main(): number {
  const args = process.argv.slice(2);
  const files = args.length
    ? args.map((p) => relative(ROOT, resolve(process.cwd(), p)).replaceAll("\\", "/")).filter((rel) => !isOutOfScope(rel))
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
