/**
 * scripts/route-inventory.ts: every writing route (POST, PUT, PATCH, DELETE)
 * the sources of server/routes and server-rs answer, read off the code.
 *
 * The answer feeds `tests/unit/route-access.test.ts`, which wants each route in
 * one declared list. So the reading errs toward saying too much:
 *   - a path whose methods are never tested accepts a write: it is `ANY <path>`;
 *   - a write method the code compares against and that no path could be tied to
 *     is reported as unread, never dropped.
 *
 * Path predicates are the ones of check-route-shadowing (exact, matchRoute,
 * regex, prefix, also through a `const` binding).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "../client/node_modules/typescript";
import { atomsIn, collectConstants, type Atom } from "./check-route-shadowing";

export const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const WRITES = new Set<string>(WRITE_METHODS);

export interface SourceFile {
  /** Repo-relative, with `/`. */
  file: string;
  source: string;
}

export interface Inventory {
  /** `<METHOD> <path>` -> the files that answer it. */
  routes: Map<string, string[]>;
  /** `file :: statement` of a write method no route could be read for. */
  unread: string[];
}

const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);
const DIFFERS = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

const isMethodRef = (n: ts.Node): boolean =>
  (ts.isIdentifier(n) && n.text === "method") || (ts.isPropertyAccessExpression(n) && n.name.text === "method");

interface MethodTest {
  node: ts.Node;
  method: string;
}

/**
 * The methods `root` tests, with the node that names each: `method === "X"`,
 * `method !== "X"` (the code past it serves X), `case "X"` of a switch on the
 * method, and `["X", "Y"].includes(method)`.
 */
function methodTests(root: ts.Node): MethodTest[] {
  const out: MethodTest[] = [];
  const add = (node: ts.Node, literal: ts.Node | undefined) => {
    if (literal && ts.isStringLiteralLike(literal) && /^[A-Z]+$/.test(literal.text)) out.push({ node, method: literal.text });
  };
  const visit = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && (EQUALS.has(n.operatorToken.kind) || DIFFERS.has(n.operatorToken.kind))) {
      if (isMethodRef(n.left)) add(n, n.right);
      else if (isMethodRef(n.right)) add(n, n.left);
    }
    if (ts.isSwitchStatement(n) && isMethodRef(n.expression)) {
      for (const clause of n.caseBlock.clauses) if (ts.isCaseClause(clause)) add(clause, clause.expression);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.arguments[0] && isMethodRef(n.arguments[0])) {
      const set = n.expression.expression;
      if (ts.isArrayLiteralExpression(set)) for (const e of set.elements) add(n, e);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

/** The method tests that hold around `node`: enclosing `if`s and `case`s, then the guards above it. */
function surroundingTests(node: ts.Node): MethodTest[] {
  const enclosing: MethodTest[] = [];
  const guards: MethodTest[] = [];
  let n = node;
  while (n.parent) {
    const p = n.parent;
    if (ts.isIfStatement(p) && p.thenStatement === n) enclosing.push(...methodTests(p.expression));
    if (ts.isCaseClause(p) && isMethodRef(p.parent.parent.expression) && ts.isStringLiteralLike(p.expression)) {
      enclosing.push({ node: p, method: p.expression.text });
    }
    if (ts.isBlock(p)) {
      for (const before of p.statements.slice(0, p.statements.indexOf(n as ts.Statement))) {
        // `if (method !== "X") return null;` hands the rest of the block to X.
        if (!ts.isIfStatement(before) || !leaves(before.thenStatement)) continue;
        const e = before.expression;
        if (ts.isBinaryExpression(e) && DIFFERS.has(e.operatorToken.kind)) guards.push(...methodTests(e));
      }
    }
    n = p;
  }
  return enclosing.length ? enclosing : guards;
}

function leaves(statement: ts.Statement): boolean {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  return ts.isBlock(statement) && statement.statements.some(leaves);
}

const pathKey = (a: Atom): string => (a.kind === "prefix" ? `${a.value}*` : a.value);

/** One way a condition can hold: the paths it asks for and the methods it asks with them. */
interface Way {
  paths: Atom[];
  tests: MethodTest[];
}

type Constants = ReturnType<typeof collectConstants>;

/**
 * The ways `expr` can hold, `||` kept apart so `(method === "PUT" && a) ||
 * (method === "POST" && b)` does not answer PUT on b. `bindings` carries what a
 * `const` was made of, methods included.
 */
function waysOf(expr: ts.Expression, constants: Constants, bindings: Map<string, Way[]>): Way[] {
  const of = (e: ts.Expression) => waysOf(e, constants, bindings);
  const both = (a: Way[], b: Way[]): Way[] => a.flatMap((x) => b.map((y) => ({ paths: [...x.paths, ...y.paths], tests: [...x.tests, ...y.tests] })));
  if (ts.isParenthesizedExpression(expr)) return of(expr.expression);
  if (ts.isIdentifier(expr)) return bindings.get(expr.text) ?? [{ paths: [], tests: [] }];
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return [...of(expr.left), ...of(expr.right)];
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return both(of(expr.left), of(expr.right));
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    return of(expr.operand).map((w) => ({ tests: w.tests, paths: w.paths.map((a) => ({ ...a, negated: !a.negated })) }));
  }
  if (ts.isConditionalExpression(expr)) return [...both(of(expr.condition), of(expr.whenTrue)), ...of(expr.whenFalse)];
  const paths = atomsIn(expr, constants, new Map([...bindings].map(([name, ways]) => [name, ways.flatMap((w) => w.paths)])));
  return [{ paths, tests: methodTests(expr) }];
}

/** `const X = "/a"` of the whole server, so a path imported under a name is still read. */
export function sharedConstants(files: readonly SourceFile[]): Map<string, string> {
  const out = new Map<string, string>();
  // Twice: a template (`${ROOT}/confirm`) may come before the constant it is made of.
  for (let pass = 0; pass < 2; pass++) {
    for (const { file, source } of files) {
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of sf.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const d of statement.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) continue;
          const value = constantValue(d.initializer, out);
          if (value?.startsWith("/")) out.set(d.name.text, value);
        }
      }
    }
  }
  return out;
}

function constantValue(node: ts.Expression, known: Map<string, string>): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isIdentifier(node)) return known.get(node.text) ?? null;
  if (!ts.isTemplateExpression(node)) return null;
  let out = node.head.text;
  for (const span of node.templateSpans) {
    const part = constantValue(span.expression, known);
    if (part === null) return null;
    out += part + span.literal.text;
  }
  return out;
}

/** The same statement twice is two entries, or a copy of a declared one would pass. */
function numbered(seen: readonly string[], key: string): string {
  let out = key;
  for (let n = 2; seen.includes(out); n++) out = `${key} (#${n})`;
  return out;
}

function readFile({ file, source }: SourceFile, add: (route: string) => void, unread: string[], shared: Map<string, string>): void {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const own = collectConstants(sf);
  const constants = { regexes: own.regexes, strings: new Map([...shared, ...own.strings]) };
  const bindings = new Map<string, Way[]>();
  const tied = new Set<ts.Node>();

  /** One `if`: the paths its condition asks for, the methods they are served with. */
  const route = (statement: ts.IfStatement, ways: Way[], guard: boolean) => {
    // A guard (`if (path !== x) return null;`) rules the statements after it.
    const block = statement.parent;
    const body: ts.Node[] = !guard ? [statement.thenStatement] : ts.isBlock(block) ? block.statements.slice(block.statements.indexOf(statement) + 1) : [];
    const around = surroundingTests(statement);
    const inside = body.flatMap(methodTests);
    for (const way of ways) {
      const paths = way.paths.filter((a) => (guard ? a.negated && a.kind !== "prefix" : !a.negated));
      if (!paths.length) continue;
      const tests = way.tests.length ? way.tests : around.length ? around : inside;
      for (const t of [...tests, ...way.tests, ...around, ...inside]) tied.add(t.node);
      const methods = [...new Set(tests.map((t) => t.method))];
      for (const a of paths) {
        if (!methods.length) {
          if (a.kind !== "prefix") add(`ANY ${pathKey(a)}`); // a bare prefix is a gate
          continue;
        }
        for (const m of methods) if (WRITES.has(m)) add(`${m} ${pathKey(a)}`);
      }
    }
  };

  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const ways = waysOf(n.initializer, constants, bindings);
      if (ways.some((w) => w.paths.length)) bindings.set(n.name.text, ways);
    }
    if (ts.isIfStatement(n)) {
      const guard = /^\{?\s*return( null| undefined)?;\s*\}?$/.test(n.thenStatement.getText(sf));
      let ways = waysOf(n.expression, constants, bindings);
      // A guard is refused by any of its alternatives: its paths and methods go together.
      if (guard) ways = [{ paths: ways.flatMap((w) => w.paths), tests: ways.flatMap((w) => w.tests) }];
      route(n, ways, guard);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const reported = new Set<number>();
  for (const t of methodTests(sf)) {
    if (!WRITES.has(t.method) || tied.has(t.node)) continue;
    const line = sf.getLineAndCharacterOfPosition(t.node.getStart(sf)).line;
    if (reported.has(line)) continue;
    reported.add(line);
    unread.push(numbered(unread, `${file} :: ${source.split("\n")[line]!.trim()}`));
  }
}

/** What follows `from` up to the parenthesis that closes the call it is inside. */
function argumentsFrom(code: string, from: number): string {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    if (code[i] === "(") depth++;
    if (code[i] === ")" && depth-- === 0) return code.slice(from, i);
  }
  return code.slice(from);
}

/**
 * The Rust front serves nothing of its own today. Whatever can mount a route
 * or take a write apart is named, so the first one has to be declared.
 */
function readRust({ file, source }: SourceFile, add: (route: string) => void, unread: string[]): void {
  const code = source.replace(/\/\/.*$/gm, "");
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  for (const mount of code.matchAll(/\.(?:route|route_service|nest|nest_service)\s*\(\s*"([^"]*)"\s*,/g)) {
    const handlers = argumentsFrom(code, mount.index + mount[0].length);
    const methods = [...handlers.matchAll(/\b(post|put|patch|delete|any)\s*\(/g)].map((m) => m[1]!);
    for (const m of methods) add(`${m.toUpperCase()} ${mount[1]}`);
    if (!methods.length && !/\bget\s*\(/.test(handlers)) add(`ANY ${mount[1]}`);
  }
  // A mount with a computed path, or a write method matched by hand.
  for (const m of code.matchAll(/\.(?:route|route_service|nest|nest_service)\s*\(\s*(?!")|Method::(?:POST|PUT|PATCH|DELETE)\b/g)) {
    unread.push(`${file} :: ${source.split("\n")[lineOf(m.index) - 1]!.trim()}`);
  }
}

export function readInventory(files: readonly SourceFile[], shared = new Map<string, string>()): Inventory {
  const routes = new Map<string, string[]>();
  const unread: string[] = [];
  for (const f of files) {
    const add = (route: string) => {
      const served = routes.get(route) ?? [];
      if (!served.includes(f.file)) routes.set(route, [...served, f.file]);
    };
    if (f.file.endsWith(".rs")) readRust(f, add, unread);
    else readFile(f, add, unread, shared);
  }
  return { routes, unread };
}

/** The access gate tests paths to refuse a caller: it serves nothing. */
const NOT_ROUTERS = new Set(["access-gate.ts"]);

export function routeSources(root: string): SourceFile[] {
  const read = (dir: string, keep: (name: string) => boolean) =>
    readdirSync(join(root, dir))
      .filter(keep)
      .sort()
      .map((name) => ({ file: `${dir}/${name}`, source: readFileSync(join(root, dir, name), "utf8") }));
  return [
    ...read("server/routes", (n) => n.endsWith(".ts") && !/\.(test|fixture)\.|-harness\.|-test-support\./.test(n) && !NOT_ROUTERS.has(n)),
    ...read("server-rs/src", (n) => n.endsWith(".rs")),
  ];
}

/** Every module of server/ and shared/ a router may import a path from. */
export function constantSources(root: string): SourceFile[] {
  return ["server", "shared"].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .map((n) => n.replaceAll("\\", "/"))
      .filter((n) => n.endsWith(".ts") && !n.includes(".test.") && !n.includes("node_modules"))
      .sort()
      .map((n) => ({ file: `${dir}/${n}`, source: readFileSync(join(root, dir, n), "utf8") })),
  );
}

const sharedByRoot = new Map<string, Map<string, string>>();

export function inventoryOf(root: string, extra: readonly SourceFile[] = []): Inventory {
  const shared = sharedByRoot.get(root) ?? sharedConstants(constantSources(root));
  sharedByRoot.set(root, shared);
  return readInventory([...routeSources(root), ...extra], shared);
}

if (import.meta.main) {
  const { routes, unread } = inventoryOf(join(import.meta.dir, ".."));
  for (const [route, files] of [...routes].sort()) console.log(`${route}  (${files.join(", ")})`);
  console.log(`\n${routes.size} routes, ${unread.length} unread:\n${unread.join("\n")}`);
}
