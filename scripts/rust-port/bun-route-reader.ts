/**
 * Reads the routes off the router sources for `bun-routes.ts`, erring toward too many.
 *
 * `check-route-shadowing.ts` looks for overlaps, so it keeps only the claims it is
 * sure of. Here a route nobody reads is a hole in the sentinel, so the reading
 * starts from every comparison with an address, whatever statement it sits in:
 *   - `=== "/api/a"`, a member of a `new Set([...])`, `matchRoute(p, "/api/a/:id")`
 *     and a regular expression closed by `$` are routes;
 *   - `startsWith("/api/a/")` and an open regular expression are a gate in front of
 *     routes, unless the code past them takes the address to pieces (`slice`,
 *     `split`, `endsWith`...): then the whole prefix is a route;
 *   - the methods are the ones the code past the comparison names; any, when it
 *     names none or hands the method on.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "../../client/node_modules/typescript";

export type RouteKind = "exact" | "pattern" | "prefix" | "regex";

export interface Route {
  kind: RouteKind;
  /** A regular expression without its slashes. */
  value: string;
  /** Null: any. */
  methods: string[] | null;
}

export interface Reading {
  routes: Route[];
  /** `line: code` of an address compared with something this reader cannot resolve, or taken to pieces under no comparison. */
  unread: string[];
}

type Methods = Set<string> | null;

const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);
const DIFFERS = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const AND = ts.SyntaxKind.AmpersandAmpersandToken;
const OR = ts.SyntaxKind.BarBarToken;
const PIECES = new Set(["slice", "split", "substring", "replace", "endsWith", "includes", "indexOf", "lastIndexOf"]);

function bare(node: ts.Node): ts.Node {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isAwaitExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
  return n;
}

const named = (n: ts.Node, name: string): boolean =>
  (ts.isIdentifier(n) && n.text === name) || (ts.isPropertyAccessExpression(n) && n.name.text === name);

const isOp = (n: ts.Node, op: ts.SyntaxKind): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind === op;

function functionOf(node: ts.Node): ts.Node {
  let n = node;
  while (n.parent && !ts.isFunctionLike(n)) n = n.parent;
  return n;
}

function leaves(statement: ts.Statement): boolean {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  return ts.isBlock(statement) && statement.statements.some(leaves);
}

function each(root: ts.Node, see: (n: ts.Node) => void): void {
  const visit = (n: ts.Node) => { see(n); ts.forEachChild(n, visit); };
  visit(root);
}

/** The strings a constant can be: its own file first, then the file it is imported from. */
class Constants {
  private readonly values = new Map<string, ts.Expression[]>();
  private readonly imports = new Map<string, string>();
  private readonly others = new Map<string, Constants>();

  constructor(sf: ts.SourceFile, private readonly path: string) {
    each(sf, (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        this.values.set(n.name.text, [...(this.values.get(n.name.text) ?? []), n.initializer]);
      }
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text.startsWith(".")) {
        const names = n.importClause?.namedBindings;
        if (names && ts.isNamedImports(names)) for (const e of names.elements) this.imports.set(e.name.text, `${n.moduleSpecifier.text}#${(e.propertyName ?? e.name).text}`);
      }
      // `export { X } from "./config"`: passed on from there.
      if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && n.exportClause && ts.isNamedExports(n.exportClause)) {
        for (const e of n.exportClause.elements) this.imports.set(e.name.text, `${n.moduleSpecifier.text}#${(e.propertyName ?? e.name).text}`);
      }
    });
  }

  /** What `name` is set to, with the constants of the file that sets it. */
  private find(name: string): Array<[ts.Expression, Constants]> {
    const own = this.values.get(name);
    if (own) return own.map((e) => [e, this]);
    const [from, exported] = this.imports.get(name)?.split("#") ?? [];
    if (!from || !exported) return [];
    const base = join(dirname(this.path), from);
    const path = [base, `${base}.ts`, join(base, "index.ts")].find((f) => f.endsWith(".ts") && existsSync(f));
    if (!path) return [];
    if (!this.others.has(path)) this.others.set(path, new Constants(parse(path, readFileSync(path, "utf8")), path));
    return this.others.get(path)!.find(exported);
  }

  /** With `hole`, a part only known while the server runs is written as that. */
  strings(node: ts.Node, depth = 0, hole?: string): string[] {
    const n = bare(node);
    if (depth > 8) return [];
    if (ts.isStringLiteralLike(n)) return [n.text];
    if (ts.isIdentifier(n)) return this.find(n.text).flatMap(([e, at]) => at.strings(e, depth + 1, hole));
    if (isOp(n, ts.SyntaxKind.PlusToken)) return this.strings(n.left, depth + 1).flatMap((a) => this.strings(n.right, depth + 1).map((b) => a + b));
    if (ts.isTemplateExpression(n)) {
      return n.templateSpans.reduce((heads, span) => heads.flatMap((h) => {
        const known = this.strings(span.expression, depth + 1, hole);
        return (known.length || !hole ? known : [hole]).map((v) => h + v + span.literal.text);
      }), [n.head.text]);
    }
    return [];
  }

  regexes(node: ts.Node, depth = 0): string[] {
    const n = bare(node);
    if (ts.isRegularExpressionLiteral(n)) return [n.text.slice(1, n.text.lastIndexOf("/")).replaceAll("\\/", "/")];
    return ts.isIdentifier(n) && depth < 8 ? this.find(n.text).flatMap(([e, at]) => at.regexes(e, depth + 1)) : [];
  }

  /** The strings of `new Set([...])` or of `[...]`. */
  members(node: ts.Node, depth = 0): string[] {
    const n = bare(node);
    if (ts.isIdentifier(n) && depth < 8) return this.find(n.text).flatMap(([e, at]) => at.members(e, depth + 1));
    if (ts.isNewExpression(n) && n.arguments?.[0]) return this.members(n.arguments[0], depth + 1);
    return ts.isArrayLiteralExpression(n) ? n.elements.flatMap((e) => this.strings(e)) : [];
  }
}

const parse = (path: string, source: string) => ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

interface Test { node: ts.Node; kind: RouteKind; values: string[] }

/** The comparison with an address `n` is, if any. */
function testAt(n: ts.Node, constants: Constants): Test | null {
  const of = (kind: RouteKind, values: string[]): Test | null => (values.length ? { node: n, kind, values } : null);
  if (ts.isBinaryExpression(n) && (EQUALS.has(n.operatorToken.kind) || DIFFERS.has(n.operatorToken.kind))) {
    const other = named(bare(n.left), "pathname") ? n.right : named(bare(n.right), "pathname") ? n.left : null;
    return other && (of("exact", constants.strings(other)) ?? of("pattern", constants.strings(other, 0, ":part").filter((v) => v.startsWith("/"))));
  }
  if (!ts.isCallExpression(n)) return null;
  const [first, second] = n.arguments;
  if (named(n.expression, "matchRoute") && second) return of("pattern", constants.strings(second));
  if (!ts.isPropertyAccessExpression(n.expression) || !first) return null;
  const on = n.expression.expression;
  switch (n.expression.name.text) {
    case "startsWith": return of("prefix", constants.strings(first));
    case "match": return of("regex", constants.regexes(first));
    case "exec": case "test": return of("regex", constants.regexes(on));
    case "has": case "includes": return named(bare(first), "pathname") ? of("exact", constants.members(on)) : null;
    default: return null;
  }
}

/** An address compared with a value `testAt` could not read. */
function comparesUnknown(n: ts.Node): boolean {
  if (ts.isBinaryExpression(n) && (EQUALS.has(n.operatorToken.kind) || DIFFERS.has(n.operatorToken.kind))) return named(bare(n.left), "pathname") || named(bare(n.right), "pathname");
  if (!ts.isCallExpression(n)) return false;
  const [first, second] = n.arguments;
  if (named(n.expression, "matchRoute") && second) return true;
  if (!ts.isPropertyAccessExpression(n.expression) || !first) return false;
  const called = n.expression.name.text;
  if (called === "startsWith" || called === "match") return named(bare(n.expression.expression), "pathname");
  return (called === "exec" || called === "test" || called === "has" || called === "includes") && named(bare(first), "pathname");
}

/** The methods a condition asks for when it holds; undefined when it says nothing of them. */
function asked(expr: ts.Node): Set<string> | undefined {
  const n = bare(expr);
  if (!ts.isBinaryExpression(n)) return undefined;
  if (EQUALS.has(n.operatorToken.kind)) {
    const other = named(bare(n.left), "method") ? bare(n.right) : named(bare(n.right), "method") ? bare(n.left) : null;
    return other && ts.isStringLiteralLike(other) ? new Set([other.text]) : undefined;
  }
  const [a, b] = [asked(n.left), asked(n.right)];
  if (isOp(n, AND)) return a && b ? meet(a, b) : a ?? b;
  return isOp(n, OR) && a && b ? new Set([...a, ...b]) : undefined;
}

/** The methods left when a refusal does NOT hold: `method !== "GET" && method !== "PUT"` leaves both. */
function spared(expr: ts.Node): Set<string> | undefined {
  const n = bare(expr);
  if (!ts.isBinaryExpression(n)) return undefined;
  if (DIFFERS.has(n.operatorToken.kind)) {
    const other = named(bare(n.left), "method") ? bare(n.right) : named(bare(n.right), "method") ? bare(n.left) : null;
    return other && ts.isStringLiteralLike(other) ? new Set([other.text]) : undefined;
  }
  const [a, b] = [spared(n.left), spared(n.right)];
  if (isOp(n, OR)) return a && b ? meet(a, b) : a ?? b;
  return isOp(n, AND) && a && b ? new Set([...a, ...b]) : undefined;
}

const meet = (a: Set<string>, b: Set<string>) => new Set([...a].filter((m) => b.has(m)));

/** Every method the code names; any, when it names none or gives the method to somebody else. */
function namedIn(nodes: readonly ts.Node[]): Methods {
  const out = new Set<string>();
  let handedOn = false;
  for (const root of nodes) each(root, (n) => {
    if (!named(n, "method") || (ts.isIdentifier(n) && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) return;
    const p = n.parent;
    if (ts.isBinaryExpression(p) && (EQUALS.has(p.operatorToken.kind) || DIFFERS.has(p.operatorToken.kind))) {
      const other = bare(p.left === n ? p.right : p.left);
      if (ts.isStringLiteralLike(other)) { out.add(other.text); return; }
    }
    // A name in an object or a type, a word in a log line: nobody receives the method.
    if (ts.isTemplateSpan(p) || ts.isPropertySignature(p) || (ts.isPropertyAssignment(p) && p.name === n)) return;
    handedOn = true;
  });
  return handedOn || !out.size ? null : out;
}

/** Where a comparison decides something, with the methods asked on the way there. */
interface Site { at: ts.Node; asks: Array<Set<string>> }

/** Where the value of `node` ends up being tested: itself, or the uses of the constant it is put in. */
function sitesOf(node: ts.Node, depth = 0): Site[] {
  const asks: Array<Set<string>> = [];
  for (let n = node; n.parent && !ts.isStatement(n) && !ts.isFunctionLike(n); n = n.parent) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && depth < 4) {
      const name = n.name;
      const sites: Site[] = [];
      each(n.parent.parent.parent, (u) => {
        if (!ts.isIdentifier(u) || u.text !== name.text || u === name) return;
        if (ts.isPropertyAccessExpression(u.parent) && u.parent.name === u) return;
        // `m[1]` past the test is a read of the value, not a test of it.
        for (const s of sitesOf(u, depth + 1)) if (conditionOf(s.at)) sites.push({ at: s.at, asks: [...asks, ...s.asks] });
      });
      return sites.length ? sites : [{ at: node, asks: [] }];
    }
    const said = askedBeside(n);
    if (said) asks.push(said);
  }
  return [{ at: node, asks: [] }];
}

/** The methods the other side of an `&&`, or the condition of a `? :`, asks for together with `n`. */
function askedBeside(n: ts.Node): Set<string> | undefined {
  const p = n.parent;
  if (isOp(p, AND)) return asked(p.left === n ? p.right : p.left);
  return ts.isConditionalExpression(p) && p.whenTrue === n ? asked(p.condition) : undefined;
}

/** The `if` whose condition `node` is part of. */
function conditionOf(node: ts.Node): ts.IfStatement | null {
  let n = node;
  while (n.parent && !ts.isStatement(n) && !ts.isFunctionLike(n)) {
    if (ts.isIfStatement(n.parent)) return n.parent.expression === n ? n.parent : null;
    n = n.parent;
  }
  return null;
}

/** Does the condition hold when the comparison does NOT: `!==`, or under a `!`. */
function negated(node: ts.Node): boolean {
  let no = ts.isBinaryExpression(node) && DIFFERS.has(node.operatorToken.kind);
  for (let n = node; n.parent && !ts.isStatement(n); n = n.parent) {
    if (ts.isPrefixUnaryExpression(n.parent) && n.parent.operator === ts.SyntaxKind.ExclamationToken) no = !no;
  }
  return no;
}

/** The code that runs once the comparison at `site` held. */
function past(site: ts.Node): readonly ts.Node[] {
  const at = conditionOf(site);
  if (!at) return [functionOf(site)];
  if (!negated(site)) return [at.thenStatement];
  if (!leaves(at.thenStatement) || !ts.isBlock(at.parent)) return [functionOf(site)];
  return [...(at.elseStatement ? [at.elseStatement] : []), ...at.parent.statements.slice(at.parent.statements.indexOf(at) + 1)];
}

/** The methods for which the comparison at `site` serves something. */
function methodsAt({ at: site, asks }: Site): Methods {
  let sure: Set<string> | undefined = asks.reduce<Set<string> | undefined>((all, one) => (all ? meet(all, one) : one), undefined);
  const and = (more: Set<string> | undefined) => { if (more) sure = sure ? meet(sure, more) : more; };
  const refusal = negated(site) && conditionOf(site) !== null;
  for (let n = site; n.parent && !ts.isFunctionLike(n); n = n.parent) {
    const p = n.parent;
    if (!refusal) and(askedBeside(n));
    else if (isOp(p, OR)) and(spared(p.left === n ? p.right : p.left));
    if (ts.isIfStatement(p) && p.thenStatement === n) and(asked(p.expression));
    if (ts.isCaseClause(p) && named(bare(p.parent.parent.expression), "method") && ts.isStringLiteralLike(p.expression)) {
      // An empty clause above falls into this one.
      and(new Set(p.parent.clauses.flatMap((c) => (ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) ? [c.expression.text] : []))));
    }
    if (ts.isBlock(p)) {
      for (const before of p.statements.slice(0, p.statements.indexOf(n as ts.Statement))) {
        if (ts.isIfStatement(before) && leaves(before.thenStatement)) and(spared(before.expression));
      }
    }
  }
  if (sure) return sure.size ? sure : null;
  return namedIn(past(site));
}

/** `if (pathname.includes("/x")) return routesOf({ pathname, ... })`: whoever gets the address reads it whole. */
function isDoor(piece: ts.PropertyAccessExpression): boolean {
  const at = piece.name.text === "includes" ? conditionOf(piece) : null;
  let handed = false;
  if (at) each(at.thenStatement, (n) => {
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === "pathname") handed = true;
    if (ts.isCallExpression(n) && n.arguments.some((a) => named(bare(a), "pathname"))) handed = true;
  });
  return handed;
}

/** The reads of `source` that name an address of `under` (`/api/` and what else the caller wants). */
export function readRoutes(source: string, path: string, under = ["/api/"]): Reading {
  const sf = parse(path, source);
  const constants = new Constants(sf, path);
  const tests: Test[] = [];
  const pieces: ts.Node[] = [];
  const unknown: ts.Node[] = [];
  each(sf, (n) => {
    const test = testAt(n, constants);
    if (test) tests.push(test);
    else if (comparesUnknown(n)) unknown.push(n);
    else if (ts.isPropertyAccessExpression(n) && PIECES.has(n.name.text) && named(bare(n.expression), "pathname") && !isDoor(n)) pieces.push(n);
  });
  const isOpen = (kind: RouteKind, value: string) => kind === "prefix" || (kind === "regex" && !value.endsWith("$"));
  const isRoute = (t: Test) => t.values.every((v) => !isOpen(t.kind, v));
  const sites = new Map(tests.map((t) => [t, sitesOf(t.node)]));
  const within = (piece: ts.Node, n: ts.Node) => piece.pos >= n.pos && piece.end <= n.end;
  // Under an `if` that already knows the whole address, a piece is a value, not a route.
  // Not when the same condition also lets a whole prefix in: `p === "/api/a" || p.startsWith("/api/a/")`.
  const alsoOpen = new Set([...sites].flatMap(([t, at]) => (isRoute(t) ? [] : at.map((s) => conditionOf(s.at)))));
  const known = [...sites].flatMap(([t, at]) => (isRoute(t) ? at.filter((s) => conditionOf(s.at) && !alsoOpen.has(conditionOf(s.at)) && !negated(s.at)).flatMap((s) => past(s.at)) : []));
  // Every other piece belongs to the closest open comparison around it.
  const holders = new Map<ts.Node, { size: number; by: Set<Site> }>();
  for (const [t, at] of sites) {
    if (isRoute(t)) continue;
    for (const s of at) {
      const own = conditionOf(s.at);
      for (const n of [...(own ? [own.expression] : []), ...past(s.at)]) {
        for (const piece of pieces) {
          if (!within(piece, n) || known.some((k) => within(piece, k))) continue;
          const size = n.end - n.pos;
          const held = holders.get(piece);
          if (!held || size < held.size) holders.set(piece, { size, by: new Set([s]) });
          else if (size === held.size) held.by.add(s);
        }
      }
    }
  }
  const unread = pieces.filter((p) => !holders.has(p) && !known.some((k) => within(p, k)));
  const takenApart = new Set([...holders.values()].flatMap((h) => [...h.by]));

  const routes: Route[] = [];
  for (const [t, at] of sites) {
    for (const value of t.values) {
      const address = t.kind === "regex" ? value.replace(/^\^/, "") : value;
      if (!under.some((u) => address.startsWith(u) || (isOpen(t.kind, value) && u.startsWith(address)))) continue;
      const used = isOpen(t.kind, value) ? at.filter((s) => takenApart.has(s)) : at;
      if (!used.length) continue;
      const sets = used.map(methodsAt);
      const methods = sets.some((s) => s === null) ? null : [...new Set(sets.flatMap((s) => [...s!]))].sort();
      routes.push({ kind: t.kind, value, methods });
    }
  }
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  return { routes, unread: [...unknown, ...unread].map((n) => `${lineOf(n)}: ${n.getText(sf).slice(0, 80)}`) };
}
