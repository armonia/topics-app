#!/usr/bin/env bun
/**
 * scripts/check-route-shadowing.ts: report two routers that claim the same
 * method + path.
 *
 * `/api/*` requests walk the routers in `API_ROUTER_ORDER`
 * (server/route-table.ts) and the first non-null answer wins. A route that an
 * EARLIER router also claims is dead code at best, and at worst a feature that
 * silently stops working (d5f4ca354: the Context Inspector was off outside
 * the old gateway provider). Nothing in the type system sees that, so this script reads the
 * route predicates of the real router sources and looks for overlaps.
 *
 * HOW. For each router in the table, the factory named in server.ts or in a stage module of
 * server/boot/ (`const xRouter = createX(...)`) leads to its source file, plus the files of
 * the sub-routers it builds (topics composes chat, history, edit...). The
 * TypeScript AST of those files yields CLAIMS: a path predicate inside an `if`
 * that does not just `return null`, with the methods tested in that condition,
 * in the enclosing ones, or in the method checks right under it:
 *   pathname === "/api/a"              exact
 *   matchRoute(pathname, "/api/a/:id") pattern (one segment per :param)
 *   /^\/api\/a\/([^/]+)$/ on pathname  regex
 *   method === "X" && pathname.startsWith("/api/a/")  prefix
 * A negated predicate (`!pathname.startsWith(...)`, `!==`) is a gate, not a claim.
 * The inline checks in server.ts's fetch that run before the table stay out:
 * they are access gates (guest, origin, CORS) that answer only on refusal.
 *
 * Then every claim of a later router is turned into a concrete sample path and
 * offered to the claims of every prior router: a match with overlapping
 * methods is a finding. Claims whose methods could not be read count as "any
 * method", so the check errs toward reporting.
 *
 * Inside ONE router the first statement that returns wins, in the order the
 * code runs: a literal route that an earlier `if` of the same function always
 * leaves the function on is dead too (findInnerShadows, which reads the code
 * as it runs and not the claims). Both kinds share KNOWN.
 *
 * KNOWN lists the overlaps that were reviewed and are intended (or reported and
 * left alone on purpose, precedence is not changed here). An overlap not in
 * KNOWN fails the run (exit 1); an entry of KNOWN that no longer matches
 * anything fails too, so the list cannot rot.
 *
 * Run: `bun run check:route-shadowing`        (exit 0 clean, 1 findings)
 *      `bun run check:route-shadowing --all`  (also print every claim)
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, dirname, join, relative } from "node:path";
import ts from "../client/node_modules/typescript";

// ROUTE_SHADOWING_ROOT points the check at another tree (its bench builds one).
const ROOT = process.env.ROUTE_SHADOWING_ROOT ? resolve(process.env.ROUTE_SHADOWING_ROOT) : resolve(import.meta.dir, "..");

/** `API_ROUTER_ORDER` as written in <root>/server/route-table.ts. */
function routerOrder(): string[] {
  const src = readFileSync(join(ROOT, "server", "route-table.ts"), "utf8");
  const list = src.match(/export const API_ROUTER_ORDER = \[([\s\S]*?)\] as const/);
  if (!list) throw new Error("check-route-shadowing: API_ROUTER_ORDER not found in server/route-table.ts");
  return [...list[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
}

export type ClaimKind = "exact" | "pattern" | "regex" | "prefix";

export interface Claim {
  router: string;
  file: string;
  line: number;
  kind: ClaimKind;
  value: string;
  /** Upper-case methods, or null when the predicate does not say (any method). */
  methods: string[] | null;
}

export interface Overlap {
  prior: Claim;
  later: Claim;
  sample: string;
  methods: string[] | null;
}

// --- extraction -------------------------------------------------------------

function isPathRef(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === "pathname";
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "pathname";
  return false;
}

function isMethodRef(node: ts.Node): boolean {
  if (ts.isIdentifier(node)) return node.text === "method";
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "method";
  return false;
}

function stripParens(node: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

const EQ = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken]);
const NOT_EQUAL = new Set([ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

export interface Atom {
  node: ts.Node;
  kind: ClaimKind;
  value: string;
  negated: boolean;
}

/**
 * Per-file constants: `const X = "lit"` and `const RE = /.../` at any depth,
 * so `pathname.startsWith(PREFIX)` and `RE.exec(pathname)` resolve.
 */
export function collectConstants(sf: ts.SourceFile): { strings: Map<string, string>; regexes: Map<string, string> } {
  const strings = new Map<string, string>();
  const regexes = new Map<string, string>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = stripParens(n.initializer);
      if (ts.isStringLiteralLike(init)) strings.set(n.name.text, init.text);
      if (ts.isRegularExpressionLiteral(init)) regexes.set(n.name.text, init.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { strings, regexes };
}

function stringValue(node: ts.Node, strings: Map<string, string>): string | null {
  const n = stripParens(node);
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isIdentifier(n) && strings.has(n.text)) return strings.get(n.text)!;
  return null;
}

function regexValue(node: ts.Node, regexes: Map<string, string>): string | null {
  const n = stripParens(node);
  if (ts.isRegularExpressionLiteral(n)) return n.text;
  if (ts.isIdentifier(n) && regexes.has(n.text)) return regexes.get(n.text)!;
  return null;
}

/** Is `node` under a logical `!` before reaching `stop`? */
function negatedWithin(node: ts.Node, stop: ts.Node): boolean {
  let n: ts.Node = node;
  while (n !== stop && n.parent) {
    const p = n.parent;
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) return true;
    n = p;
  }
  return false;
}

/** The path atom a node IS, if any. */
function atomOf(n: ts.Node, constants: ReturnType<typeof collectConstants>): Omit<Atom, "negated"> | null {
  if (ts.isBinaryExpression(n) && (EQ.has(n.operatorToken.kind) || NOT_EQUAL.has(n.operatorToken.kind))) {
    const lit = isPathRef(n.left) ? stringValue(n.right, constants.strings) : isPathRef(n.right) ? stringValue(n.left, constants.strings) : null;
    if (lit !== null && lit.startsWith("/")) return { node: n, kind: "exact", value: lit };
  }
  if (ts.isCallExpression(n)) {
    const called = n.expression;
    const calledName = ts.isIdentifier(called) ? called.text : ts.isPropertyAccessExpression(called) ? called.name.text : "";
    if (calledName === "matchRoute" && n.arguments.length >= 2 && isPathRef(n.arguments[0])) {
      const pat = stringValue(n.arguments[1], constants.strings);
      if (pat) return { node: n, kind: "pattern", value: pat };
    }
    if (ts.isPropertyAccessExpression(called)) {
      const m = called.name.text;
      if (m === "startsWith" && isPathRef(called.expression) && n.arguments[0]) {
        const lit = stringValue(n.arguments[0], constants.strings);
        if (lit) return { node: n, kind: "prefix", value: lit };
      }
      if (m === "match" && isPathRef(called.expression) && n.arguments[0]) {
        const re = regexValue(n.arguments[0], constants.regexes);
        if (re) return { node: n, kind: "regex", value: re };
      }
      if ((m === "exec" || m === "test") && n.arguments[0] && isPathRef(n.arguments[0])) {
        const re = regexValue(called.expression, constants.regexes);
        if (re) return { node: n, kind: "regex", value: re };
      }
    }
  }
  return null;
}

export function atomsIn(expr: ts.Node, constants: ReturnType<typeof collectConstants>, bindings: Map<string, Atom[]>): Atom[] {
  const out: Atom[] = [];
  const visit = (n: ts.Node) => {
    const a = atomOf(n, constants);
    if (a) {
      const notEqual = ts.isBinaryExpression(n) && NOT_EQUAL.has(n.operatorToken.kind);
      out.push({ ...a, negated: notEqual || negatedWithin(n, expr) });
      return;
    }
    if (ts.isIdentifier(n) && bindings.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
      const inverted = negatedWithin(n, expr);
      for (const b of bindings.get(n.text)!) out.push({ ...b, negated: b.negated !== inverted });
      return;
    }
    if (ts.isFunctionLike(n)) return;
    // A path value passed INTO a call (`levelFor(db, id)`) is data, not a test
    // of the path: only the called side keeps the predicate.
    if (ts.isCallExpression(n)) { visit(n.expression); return; }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

function methodsIn(expr: ts.Node): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && EQ.has(n.operatorToken.kind)) {
      const lit = isMethodRef(n.left) ? stripParens(n.right) : isMethodRef(n.right) ? stripParens(n.left) : null;
      if (lit && ts.isStringLiteralLike(lit) && !negatedWithin(n, expr)) out.push(lit.text.toUpperCase());
    }
    if (ts.isFunctionLike(n)) return;
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

/** `method !== "X"` in a guard clause: the code after it serves X. */
function methodsRefusedIn(expr: ts.Node): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isBinaryExpression(n) && NOT_EQUAL.has(n.operatorToken.kind)) {
      const lit = isMethodRef(n.left) ? stripParens(n.right) : isMethodRef(n.right) ? stripParens(n.left) : null;
      if (lit && ts.isStringLiteralLike(lit)) out.push(lit.text.toUpperCase());
    }
    if (ts.isFunctionLike(n)) return;
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

/** `if (...) return null;` and `if (...) { return null; }` let the request through. */
function onlyReturnsNull(stmt: ts.Statement): boolean {
  const body = ts.isBlock(stmt) ? (stmt.statements.length === 1 ? stmt.statements[0] : null) : stmt;
  if (!body || !ts.isReturnStatement(body)) return false;
  const e = body.expression && stripParens(body.expression);
  return !!e && (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined"));
}

/** Methods tested by the `if`s that enclose `node` on their then-branch. */
function enclosingMethods(node: ts.Node, root: ts.Node): string[] {
  const out: string[] = [];
  let n = node;
  while (n.parent && n !== root) {
    const p = n.parent;
    if (ts.isIfStatement(p) && p.thenStatement === n) out.push(...methodsIn(p.expression));
    if (ts.isFunctionLike(p)) break;
    n = p;
  }
  return out;
}

/** Methods tested by method-only `if`s directly inside a then-branch. */
function nestedMethods(stmt: ts.Statement): string[] {
  const statements = ts.isBlock(stmt) ? stmt.statements : ts.factory.createNodeArray([stmt]);
  const out: string[] = [];
  for (const s of statements) if (ts.isIfStatement(s)) out.push(...methodsIn(s.expression));
  return out;
}

export function extractClaims(source: string, file: string, router: string): { claims: Claim[]; opaque: number } {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const constants = collectConstants(sf);
  const bindings = new Map<string, Atom[]>();
  const claims: Claim[] = [];
  let opaque = 0;
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const atoms = atomsIn(n.initializer, constants, bindings);
      if (atoms.length) bindings.set(n.name.text, atoms);
    }
    if (ts.isIfStatement(n)) {
      const atoms = atomsIn(n.expression, constants, bindings).filter((a) => !a.negated);
      if (atoms.length && !onlyReturnsNull(n.thenStatement)) {
        let methods = [...methodsIn(n.expression), ...enclosingMethods(n, sf)];
        if (!methods.length) methods = nestedMethods(n.thenStatement);
        const set = methods.length ? [...new Set(methods)].sort() : null;
        for (const a of atoms) {
          if (a.kind === "prefix" && !set) continue; // a bare prefix is a gate, not a route
          claims.push({ router, file, line: lineOf(n), kind: a.kind, value: a.value, methods: set });
        }
      }
    }
    // Guard clause: `if (pathname !== "/api/x") return null;` hands the rest
    // of the block to /api/x. A negated prefix stays a gate.
    if (ts.isIfStatement(n) && onlyReturnsNull(n.thenStatement)) {
      const guarded = atomsIn(n.expression, constants, bindings).filter((a) => a.negated && a.kind !== "prefix");
      if (guarded.length) {
        const methods = [...methodsRefusedIn(n.expression), ...enclosingMethods(n, sf)];
        if (!methods.length && ts.isBlock(n.parent)) {
          const rest = n.parent.statements.slice(n.parent.statements.indexOf(n) + 1);
          for (const r of rest) if (ts.isIfStatement(r)) methods.push(...methodsIn(r.expression));
        }
        const set = methods.length ? [...new Set(methods)].sort() : null;
        for (const a of guarded) claims.push({ router, file, line: lineOf(n), kind: a.kind, value: a.value, methods: set });
      }
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isPathRef(n.expression.expression)) {
      const m = n.expression.name.text;
      if (m === "endsWith" || m === "includes" || m === "split") opaque++;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // One claim per (kind, value, methods): the same predicate repeated in a
  // router is that router's business, not an overlap.
  const seen = new Set<string>();
  return {
    claims: claims.filter((c) => {
      const k = `${c.kind} ${c.value} ${c.methods?.join(",") ?? "*"}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
    opaque,
  };
}

// --- matching -----------------------------------------------------------------

// Same algorithm as `matchRoute` in server/utils.ts (it lives inside
// createAppContext and cannot be imported without building a context).
function matchPattern(pathname: string, pattern: string): boolean {
  const pp = pattern.split("/");
  const xp = pathname.split("/");
  if (pp.length !== xp.length) return false;
  return pp.every((seg, i) => seg.startsWith(":") || seg === xp[i]);
}

export function claimMatches(c: Claim, path: string): boolean {
  switch (c.kind) {
    case "exact": return path === c.value;
    case "pattern": return matchPattern(path, c.value);
    case "prefix": return path.startsWith(c.value);
    case "regex": try { return new RegExp(c.value.slice(1, c.value.lastIndexOf("/")), c.value.slice(c.value.lastIndexOf("/") + 1)).test(path); } catch { return false; }
  }
}

/** A concrete path the claim accepts, or null when none could be built. */
export function sampleOf(c: Claim): string | null {
  let s: string;
  switch (c.kind) {
    case "exact": return c.value;
    case "pattern": s = c.value.split("/").map((seg) => (seg.startsWith(":") ? "s1" : seg)).join("/"); break;
    case "prefix": s = c.value + (c.value.endsWith("/") ? "s1" : "/s1"); break;
    case "regex": {
      let body = c.value.slice(1, c.value.lastIndexOf("/"));
      body = body.replace(/^\^/, "").replace(/\$$/, "");
      body = body
        .replace(/\(\?:[^()]*\)\?/g, "")            // optional groups: drop
        .replace(/\(\?<\w+>/g, "(")                 // named groups: plain
        .replace(/\(\?:/g, "(")
        .replace(/\[\^\/\]\+|\[\^\/\]\*|\\d\+|\[\\w-\]\+|\[\\w\.-\]\+|\[a-zA-Z0-9_-\]\+|\.\+|\.\*|\\w\+/g, "s1")
        .replace(/\(([^()|]*)\|[^()]*\)/g, "$1")   // alternation: first branch
        .replace(/[()]/g, "")
        .replace(/\\\//g, "/")
        .replace(/\\\./g, ".")
        .replace(/\\-/g, "-");
      s = body;
      break;
    }
  }
  return claimMatches(c, s) ? s : null;
}

function methodsOverlap(a: string[] | null, b: string[] | null): string[] | null | false {
  if (!a) return b;
  if (!b) return a;
  const both = a.filter((m) => b.includes(m));
  return both.length ? both : false;
}

/** Every later claim that an prior router also claims. `order` is precedence. */
export function findOverlaps(claimsByRouter: Map<string, Claim[]>, order: string[]): { overlaps: Overlap[]; unsampled: Claim[] } {
  const overlaps: Overlap[] = [];
  const unsampled: Claim[] = [];
  order.forEach((laterName, li) => {
    for (const later of claimsByRouter.get(laterName) ?? []) {
      const sample = sampleOf(later);
      if (sample === null) { unsampled.push(later); continue; }
      if (!sample.startsWith("/api/")) continue;
      for (const priorName of order.slice(0, li)) {
        for (const prior of claimsByRouter.get(priorName) ?? []) {
          if (!claimMatches(prior, sample)) continue;
          const methods = methodsOverlap(prior.methods, later.methods);
          if (methods === false) continue;
          overlaps.push({ prior, later, sample, methods });
        }
      }
    }
  });
  return { overlaps, unsampled };
}

// --- shadowing inside one router --------------------------------------------

/*
 * The claims above are a flat list per router, which is right across routers
 * (the table runs them in order) and wrong inside one: whether an `if` hides
 * a later one depends on the code between them. So findInnerShadows reads the
 * code as it runs. A literal route is `pathname === "/api/x/keep"` in the
 * condition of an `if` (through `&&`, `||`, parentheses), or the guard
 * `if (pathname !== "/api/x/keep") return null;` that hands it the rest of the
 * block. For every method it serves, the request is followed through the
 * statements that run before it in the same function: the first one that
 * always leaves decides. Any return or throw leaves the function, `return
 * null` and `return fail(e)` as surely as a Response; a break or continue
 * jumps past the literal, which sits inside the loop or switch it leaves.
 * When a path test of that statement held, the literal is dead for that
 * method and the test is the winner. A statement that always leaves with no
 * path test (`if (method !== "GET") return 405`) is a gate: wherever it sits
 * before the literal, that method never reaches the literal. A `switch` on
 * the method runs from the clause the method enters, through the clauses it
 * falls into, before the literal and around it.
 * Whatever cannot be evaluated (a field of a match, a call, a name that is not
 * the request's) is unknown, and unknown is never a finding: a wrong finding
 * is a red run on correct code. So a read of the method this check cannot
 * evaluate (`WRITE.has(method)`, `isWrite(method, pathname)`, a test of a
 * name whose value is made of such a read: `const kind = methodKind(method)`,
 * `const is = (v) => method === v`) lets no method we can name reach the
 * literal, when it is the literal's condition or one around it (an `if`, a
 * `while`, a switch label). `null`, `undefined` and `false` are false, so
 * `const body = method === "POST" ? await readJSON(req) : null` is false for
 * GET. The name of a field (`job.method`, `{ method: "HEAD" }`), a type (`as
 * { method?: string }`) and a parameter of a function inside what is read
 * (`calls.some((c) => c.method === "reap")`, `(method) => method.trim()`)
 * are not the request. Elsewhere such a read matters only where it may
 * refuse the method: an `if` whose condition it can make certain, on a side
 * that then ends otherwise (`if (!READ.has(method)) return 405`), or a call
 * that checks the method (`requireMethod(method, "POST")`, `assertWrite(method)`:
 * see checksMethod for the shapes). In the literal's body that method is not
 * served. Before the literal it may be a gate, and a gate is not a finding:
 * so the method is unknown when that statement runs before the winner (`if
 * (!ALLOWED.has(method)) return 405` at the top, even under a literal that
 * names the method), and after it unless the literal names the method. A
 * call only handed the method (a log, a trace, a metric, whatever its tags)
 * refuses nothing, nor does a sub-router before the literal whose answer is
 * passed on (`if (r) return r`, see passesOn): the routes after them are
 * judged. What stays unknown on purpose, at the cost of a dead route: a
 * sub-router's answer in the literal's body (it may be a refusal), a call
 * named for a check (`checkLatency(method, t0)`, `ensureLogged(method)`)
 * wherever it runs, a method the literal's body never names when its top
 * statements test the method (`if (method === "POST") return json(x); return
 * json({ error })` and `if (method !== "POST") return json({ error })` read
 * as `if (method === "DELETE") return json(x); return json(list)`: the last
 * return may refuse with a 200), and a
 * literal's clause the method falls into past a statement (`case "GET":
 * fail(405);` reads as `case "POST": log();`). And
 * what stays a finding although it may be a false one, because the code
 * cannot tell it from a dead route: a refusal through a call handed the
 * method and a value (`methodGate(method, WRITE_METHODS)` reads as
 * `metrics.add(method, COUNTER)`), an alias of the request object (`const
 * request = req`, `req["method"]`, `const { method: verb } = req`), a `let`
 * set under a method test, a rewritten `url.pathname`, and a closure with a
 * `pathname` of its own.
 * A literal that answers `true` or `false`, or sits in a function typed to
 * answer a boolean, belongs to a predicate (a guest check next to the
 * router), not to a route. "*" in a finding is a method the code does not
 * name.
 */

/** A path test that held for the literal: what the finding names as the winner. */
interface Via { kind: ClaimKind; value: string }

/**
 * How a statement ends for one request, which statement's path test decided
 * it, and the return (or throw, break) that left. `method`: a read of the
 * method this check cannot evaluate decides whether it leaves, or, when it
 * always leaves, by which exit.
 */
interface Outcome { flow: Flow; via?: Via; at?: ts.Statement; exit?: ts.Statement; method?: true }

/**
 * The request being followed. `method` "*" stands for a method the code does
 * not name. `before`: it is followed through the statements that run before
 * the literal, not through the literal's own body.
 */
interface Req { path: string; method: string; before?: true }

/**
 * How a statement ends for one request: it always leaves, it may go on to the
 * next statement, or it may break out of the switch being followed (which
 * then goes on).
 */
type Flow = "leaves" | "goes-on" | "breaks";
const GOES_ON: Outcome = { flow: "goes-on" };
const BREAKS: Outcome = { flow: "breaks" };
/**
 * `o`, marked as depending on the method when one of `parts` is. A part that
 * always leaves counts only when `o` leaves too: the method picks its exit,
 * not whether `o` goes on (`if (guest) { if (!READ.has(method)) return 403;
 * return json(x); }` goes on for every method a non-guest has).
 */
const marked = (o: Outcome, ...parts: Outcome[]): Outcome => (!o.method && parts.some((p) => p.method && (o.flow === "leaves" || p.flow !== "leaves")) ? { ...o, method: true } : o);

function unwrap(node: ts.Node): ts.Node {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isAwaitExpression(n)) n = n.expression;
  return n;
}

function statementsOf(n: ts.Node): readonly ts.Statement[] | null {
  if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) return n.statements;
  return null;
}

function bindsName(b: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(b)) return b.text === name;
  return b.elements.some((e) => !ts.isOmittedExpression(e) && bindsName(e.name, name));
}

/** Names an assignment target writes: `x`, `[x, y]`, `{ x, a: y }`, `...x`. */
function targetNames(t: ts.Node, out: string[] = []): string[] {
  const n = unwrap(t);
  if (ts.isIdentifier(n)) out.push(n.text);
  else if (ts.isArrayLiteralExpression(n)) n.elements.forEach((e) => targetNames(e, out));
  else if (ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) targetNames(n.expression, out);
  else if (ts.isObjectLiteralExpression(n)) {
    for (const p of n.properties) {
      if (ts.isShorthandPropertyAssignment(p)) out.push(p.name.text);
      else if (ts.isPropertyAssignment(p)) targetNames(p.initializer, out);
      else if (ts.isSpreadAssignment(p)) targetNames(p.expression, out);
    }
  }
  return out;
}

const reassignedCache = new WeakMap<ts.Node, Map<string, boolean>>();

/** Is `name` written anywhere in `scope`: `=`, `+=`, `++`, destructuring, a for-of/in target. */
function reassigned(name: string, scope: ts.Node): boolean {
  let byName = reassignedCache.get(scope);
  if (!byName) reassignedCache.set(scope, (byName = new Map()));
  const cached = byName.get(name);
  if (cached !== undefined) return cached;
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    const target = ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? n.left
      : (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) ? n.operand
      : (ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer) ? n.initializer
      : null;
    if (target && targetNames(target).includes(name)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(scope);
  byName.set(name, found);
  return found;
}

/**
 * What an identifier means where it is used, found the way the language does:
 * up the enclosing blocks and functions. A parameter that its function never
 * assigns, the initializer of a `const|let` declared before the use and never
 * assigned again, or another binding: destructuring, var, a reassigned let, a
 * loop or catch variable, a declaration after the use. A parameter keeps its
 * function. Another binding declared before the use keeps its initializer as
 * `from` (`const [verb] = [method]`): what its value is made of, not its
 * value. Null when nothing in the file declares it.
 */
type Binding = { param: ts.SignatureDeclaration } | { init: ts.Expression } | { from?: ts.Expression };
const bindingCache = new WeakMap<ts.Identifier, Binding | null>();

function bindingOf(id: ts.Identifier): Binding | null {
  if (bindingCache.has(id)) return bindingCache.get(id)!;
  const name = id.text;
  let found: Binding | null = null;
  let child: ts.Node = id;
  search: for (let n = id.parent; n; child = n, n = n.parent) {
    if (ts.isFunctionLike(n)) {
      const p = n.parameters.find((q) => bindsName(q.name, name));
      if (p) { found = ts.isIdentifier(p.name) && !reassigned(name, n) ? { param: n } : {}; break; }
    }
    if ((ts.isCatchClause(n) && n.variableDeclaration && bindsName(n.variableDeclaration.name, name))
      || ((ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) && n.initializer && ts.isVariableDeclarationList(n.initializer)
        && n.initializer.declarations.some((d) => bindsName(d.name, name)))) { found = {}; break; }
    const list = statementsOf(n);
    if (!list) continue;
    const at = list.indexOf(child as ts.Statement);
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) {
        if (!bindsName(d.name, name)) continue;
        const flags = s.declarationList.flags;
        const before = at >= 0 && i < at;
        const usable = before && (flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) && ts.isIdentifier(d.name) && d.initializer;
        found = usable && ((flags & ts.NodeFlags.Const) || !reassigned(name, n)) ? { init: d.initializer! } : { from: before ? d.initializer : undefined };
        break search;
      }
    }
  }
  bindingCache.set(id, found);
  return found;
}

function initOf(n: ts.Node): ts.Expression | null {
  const b = ts.isIdentifier(n) ? bindingOf(n) : null;
  return b && "init" in b ? b.init : null;
}

/** The function `n` is a parameter of, if it is one. */
function paramOf(n: ts.Node): ts.SignatureDeclaration | undefined {
  const b = ts.isIdentifier(n) ? bindingOf(n) : null;
  return b && "param" in b ? b.param : undefined;
}

/**
 * The request's `pathname` or `method`: the parameter of that name, or that
 * field of a parameter (`url.pathname`, `req.method`). A local of the same
 * name, or the field of anything else (`body.method`), is not the request.
 */
function isReq(node: ts.Node, field: "pathname" | "method"): boolean {
  const n = unwrap(node);
  if (ts.isIdentifier(n)) return n.text === field && !!paramOf(n);
  return ts.isPropertyAccessExpression(n) && n.name.text === field && !!paramOf(n.expression);
}

/**
 * The method of the request itself: the `method` parameter, or `.method` of
 * the request parameter (`req.method`), not that field of another parameter
 * (`spec.method`, a router's own argument). The request is the parameter typed
 * `Request`, or with no type one named `req` or `request` (`_req` too).
 */
function isRequestMethod(node: ts.Node): boolean {
  const n = unwrap(node);
  if (!ts.isPropertyAccessExpression(n)) return isReq(n, "method");
  const holder = n.expression;
  const param = ts.isIdentifier(holder) ? paramOf(holder)?.parameters.find((q) => bindsName(q.name, holder.text)) : undefined;
  if (!param || n.name.text !== "method") return false;
  const type = param.type;
  return type ? ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === "Request" : ts.isIdentifier(param.name) && /^_?req(uest)?$/.test(param.name.text);
}

function literalOf(node: ts.Node, depth = 0): string | null {
  const n = unwrap(node);
  if (ts.isStringLiteralLike(n)) return n.text;
  const init = depth < 3 ? initOf(n) : null;
  return init ? literalOf(init, depth + 1) : null;
}

/** A regex literal, unless g or y makes its `test` depend on the call before. */
function regexOf(node: ts.Node, depth = 0): RegExp | null {
  const n = unwrap(node);
  if (ts.isRegularExpressionLiteral(n)) {
    const cut = n.text.lastIndexOf("/");
    const flags = n.text.slice(cut + 1);
    if (/[gy]/.test(flags)) return null;
    try { return new RegExp(n.text.slice(1, cut), flags); } catch { return null; }
  }
  const init = depth < 3 ? initOf(n) : null;
  return init ? regexOf(init, depth + 1) : null;
}

/**
 * `method`: unknown because it reads the request's method in a way this check
 * cannot evaluate. `can`, with it: the values that read can make it take for
 * sure (`isWrite(method)` both, `ready && isWrite(method)` only false).
 */
interface Truth { v: boolean | null; via?: Via; method?: true; can?: { yes: boolean; no: boolean } }
const UNKNOWN: Truth = { v: null };
const METHOD_UNKNOWN: Truth = { v: null, method: true, can: { yes: true, no: true } };
const held = (v: boolean, via: Via): Truth => (v ? { v, via } : { v });
/** Is it `v`, or can a read of the method make it `v` for sure. */
const canBe = (t: Truth, v: boolean): boolean => t.v === v || (t.v === null && !!t.can && (v ? t.can.yes : t.can.no));
/** Unknown; on the method when an unknown part is, with the values (`yes`, `no`) that read can give it. */
const unknownOf = (yes: boolean, no: boolean, ...parts: Truth[]): Truth => (parts.some((p) => p.v === null && p.method) ? { v: null, method: true, can: { yes, no } } : UNKNOWN);

const readsCache = new WeakMap<ts.Node, boolean>();

/**
 * The request's method, or a name that holds it: `verb` after `const verb =
 * method.toUpperCase()`, through any number of names (each is declared before
 * the one that reads it, so the chain ends).
 */
function isMethodValue(node: ts.Node): boolean {
  const n = unwrap(node);
  if (isReq(n, "method")) return true;
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) return isMethodValue(n.expression.expression);
  const init = initOf(n);
  return !!init && isMethodValue(init);
}

/**
 * Does `node` read the request's method anywhere inside it, itself or through
 * a name whose value is made of a read of it (`const kind =
 * methodKind(method)`, `const is = (v) => method === v`). Field names, types
 * and parameters of a function that starts inside `node` read nothing.
 */
function readsMethod(node: ts.Node): boolean {
  let r = readsCache.get(node);
  if (r === undefined) {
    const request = (id: ts.Node, fn = paramOf(id)) => !!fn && fn.pos < node.pos;
    const visit = (n: ts.Node): boolean => {
      if (ts.isTypeNode(n) || (ts.isIdentifier(n) && isFieldName(n))) return false;
      if (ts.isPropertyAccessExpression(n) && n.name.text === "method" && request(n.expression)) return true;
      if (!ts.isIdentifier(n)) return !!ts.forEachChild(n, (c) => visit(c) || undefined);
      const b = bindingOf(n);
      const source = b && ("init" in b ? b.init : "from" in b ? b.from : undefined);
      return (n.text === "method" && request(n)) || (!!source && readsMethod(source));
    };
    readsCache.set(node, (r = visit(node)));
  }
  return r;
}

/** `method === "X"` or `pathname === "/x"`, either side, for `req`; null for any other comparison. */
function equality(n: ts.BinaryExpression, req: Req): Truth | null {
  for (const [ref, other] of [[n.left, n.right], [n.right, n.left]]) {
    const lit = literalOf(other);
    if (lit === null) continue;
    if (isReq(ref, "method")) return { v: req.method === lit };
    if (isReq(ref, "pathname")) return held(req.path === lit, { kind: "exact", value: lit });
  }
  return null;
}

/** The truth of a condition for `req`: true, false, or null when it depends on something else. */
function truthOf(node: ts.Node, req: Req, depth = 0): Truth {
  const n = unwrap(node);
  // `method === "GET" ? RE.exec(pathname) : null` (topics.ts:1414): the branch
  // the condition picks; with the condition unknown, only what both agree on.
  if (ts.isConditionalExpression(n)) {
    const c = truthOf(n.condition, req, depth);
    if (c.v !== null) {
      const r = truthOf(c.v ? n.whenTrue : n.whenFalse, req, depth);
      return r.v === true ? { v: true, via: r.via ?? c.via } : r;
    }
    const a = truthOf(n.whenTrue, req, depth);
    const b = truthOf(n.whenFalse, req, depth);
    if (a.v !== null && a.v === b.v) return { v: a.v };
    const sure = (v: boolean) => (canBe(a, v) && canBe(b, v)) || (canBe(c, true) && canBe(a, v)) || (canBe(c, false) && canBe(b, v));
    return unknownOf(sure(true), sure(false), c, a, b);
  }
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) {
    const r = truthOf(n.operand, req, depth);
    return r.v === null ? unknownOf(canBe(r, false), canBe(r, true), r) : { v: !r.v };
  }
  const and = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
  if (ts.isBinaryExpression(n) && (and || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    const a = truthOf(n.left, req, depth);
    const b = truthOf(n.right, req, depth);
    if (and) {
      if (a.v === false || b.v === false) return { v: false };
      return a.v && b.v ? { v: true, via: a.via ?? b.via } : unknownOf(canBe(a, true) && canBe(b, true), canBe(a, false) || canBe(b, false), a, b);
    }
    if (a.v) return a;
    if (b.v) return b;
    return a.v === false && b.v === false ? { v: false } : unknownOf(canBe(a, true) || canBe(b, true), canBe(a, false) && canBe(b, false), a, b);
  }
  // An atom this check cannot evaluate that reads the method says nothing
  // about which methods it lets through, whatever else it is handed
  // (`isWrite(method, pathname)`, `kind === "write"` after `const kind =
  // methodKind(method)`). A name atomTruth followed to its initializer was
  // judged there (`body` after `const body = method === "POST" ? await
  // readJSON(req) : null` is false for GET, unknown but not on the method for
  // POST).
  const r = atomTruth(n, req, depth);
  return r.v === null && !(depth < 3 && initOf(n)) && readsMethod(n) ? METHOD_UNKNOWN : r;
}

/** The truth of a comparison, a call, a name, or `null`, `undefined` and `false` (false). */
function atomTruth(n: ts.Node, req: Req, depth: number): Truth {
  if (n.kind === ts.SyntaxKind.NullKeyword || n.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(n) && n.text === "undefined")) return { v: false };
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (EQ.has(op) || NOT_EQUAL.has(op)) {
      const eq = equality(n, req);
      return !eq ? UNKNOWN : NOT_EQUAL.has(op) ? { v: !eq.v } : eq;
    }
    return UNKNOWN;
  }
  if (ts.isCallExpression(n)) {
    const called = n.expression;
    const name = ts.isIdentifier(called) ? called.text : ts.isPropertyAccessExpression(called) ? called.name.text : "";
    if (name === "matchRoute" && n.arguments.length >= 2 && isReq(n.arguments[0], "pathname")) {
      const pattern = literalOf(n.arguments[1]);
      return pattern === null ? UNKNOWN : held(matchPattern(req.path, pattern), { kind: "pattern", value: pattern });
    }
    if (!ts.isPropertyAccessExpression(called) || n.arguments.length !== 1) return UNKNOWN;
    if (isReq(called.expression, "pathname")) {
      if (name === "match") {
        const re = regexOf(n.arguments[0]);
        return re ? held(re.test(req.path), { kind: "regex", value: String(re) }) : UNKNOWN;
      }
      const s = literalOf(n.arguments[0]);
      if (s === null) return UNKNOWN;
      if (name === "startsWith") return held(req.path.startsWith(s), { kind: "prefix", value: s });
      if (name === "endsWith") return { v: req.path.endsWith(s) };
      if (name === "includes") return { v: req.path.includes(s) };
      return UNKNOWN;
    }
    if ((name === "test" || name === "exec") && isReq(n.arguments[0], "pathname")) {
      const re = regexOf(called.expression);
      return re ? held(re.test(req.path), { kind: "regex", value: String(re) }) : UNKNOWN;
    }
    return UNKNOWN;
  }
  const init = depth < 3 ? initOf(n) : null;
  return init ? truthOf(init, req, depth + 1) : UNKNOWN;
}

/** The statements of `list` in order: the first that leaves (or breaks out of `sw`) decides. */
function listFlow(list: readonly ts.Statement[], req: Req, sw?: ts.SwitchStatement): Outcome {
  let seen = GOES_ON;
  for (const s of list) {
    const r = flowOf(s, req, sw);
    if (r.flow !== "goes-on") return marked(r, seen);
    seen = marked(seen, r);
  }
  return seen;
}

/** An unlabeled break in `nodes` that ends the switch they sit in, not a loop or switch inside them. */
function breaksOut(nodes: readonly ts.Node[]): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found || ts.isFunctionLike(n) || ts.isIterationStatement(n, false) || ts.isSwitchStatement(n)) return;
    if (ts.isBreakStatement(n) && !n.label) found = true;
    ts.forEachChild(n, visit);
  };
  nodes.forEach(visit);
  return found;
}

/**
 * How a switch reads the request's method: "method" when it switches on it
 * (`method.toUpperCase()` too, a request's method is upper case already),
 * "opaque" when it reads it some other way (`method.toLowerCase()`,
 * `norm(method)`, a label: `switch (true) { case method === "POST": }`), null
 * when it does not read it. The method field of any parameter is the method
 * (`r.method`), as main reads it, except when `walked`: the switch is followed
 * to see how it ends (flowOf), and only the request itself may be followed
 * into a clause that leaves. `switch (spec.method)` of a router's own argument
 * decides nothing about the request: it reads nothing of it.
 */
function switchOn(sw: ts.SwitchStatement, walked = false): "method" | "opaque" | null {
  const d = unwrap(sw.expression);
  const upper = ts.isCallExpression(d) && !d.arguments.length && ts.isPropertyAccessExpression(d.expression) && d.expression.name.text === "toUpperCase";
  const subject = upper ? d.expression.expression : d;
  if (isReq(subject, "method")) return walked && !isRequestMethod(subject) ? null : "method";
  return readsMethod(d) || sw.caseBlock.clauses.some((c) => ts.isCaseClause(c) && readsMethod(c.expression)) ? "opaque" : null;
}

/** The clause of a switch on the method that `method` enters: its index, -1 for none, null when a label before the match cannot be read. */
function entryOf(sw: ts.SwitchStatement, method: string): number | null {
  const clauses = sw.caseBlock.clauses;
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i]!;
    if (!ts.isCaseClause(c)) continue;
    const label = literalOf(c.expression);
    if (label === null) return null;
    if (label === method) return i;
  }
  return clauses.findIndex(ts.isDefaultClause);
}

/**
 * How `stmt` ends for `req`. `sw` is the switch being followed, when `stmt`
 * runs in one of its clauses: an unlabelled break reached there ends it.
 */
function flowOf(stmt: ts.Statement, req: Req, sw?: ts.SwitchStatement): Outcome {
  if (ts.isBlock(stmt)) return listFlow(stmt.statements, req, sw);
  if (ts.isIfStatement(stmt)) {
    const c = truthOf(stmt.expression, req);
    if (c.v === true) {
      const t = flowOf(stmt.thenStatement, req, sw);
      // Its path test held and the request leaves under it, whatever the
      // code there reads: this if is the winner.
      return t.flow === "leaves" && c.via ? { flow: "leaves", via: c.via, at: stmt, exit: t.exit } : t;
    }
    const e = stmt.elseStatement ? flowOf(stmt.elseStatement, req, sw) : GOES_ON;
    if (c.v === false) return e;
    // Unknown: it leaves for sure only if both sides do, and then no path test
    // of this condition decided; it may break if either side may. A read of
    // the method this check cannot evaluate decides it when it can make the
    // condition certain on a side that ends otherwise (`if (!READ.has(method))
    // return 405`, not `if (!ready && isRosterRoute(pathname, method)) return
    // 503`), and picks the exit when both sides leave (`if (WRITE.has(method))
    // return json(x); else return 405`). Not before the literal when the if
    // passes on what a sub-router answered: that answers for paths of its own,
    // it refuses no method on every path. In the literal's body the same
    // answer may be a refusal.
    const t = flowOf(stmt.thenStatement, req, sw);
    const flow: Flow = t.flow === "breaks" || e.flow === "breaks" ? "breaks" : t.flow === "leaves" && e.flow === "leaves" ? "leaves" : "goes-on";
    const decides = c.method && (flow === "leaves" || (canBe(c, true) && t.flow !== flow) || (canBe(c, false) && e.flow !== flow)) && !(req.before && passesOn(stmt));
    return decides ? { flow, method: true } : marked({ flow }, t, e);
  }
  // An unlabelled break here ends the switch being followed. Any other break
  // or continue reached here jumps out of every statement this check walks
  // through (blocks, ifs, trys, the switches it follows), so it lands past
  // the literal.
  if (ts.isBreakStatement(stmt) && sw && !stmt.label) return BREAKS;
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt)) return { flow: "leaves", exit: stmt };
  if (ts.isTryStatement(stmt)) {
    // A finally that leaves (or breaks) decides. Otherwise a throw out of the
    // try lands in the catch (with none it leaves the function). A try whose
    // path test held wins when the catch leaves; otherwise a read of the
    // method in the try or in the catch picks whether it goes on.
    const f = stmt.finallyBlock ? flowOf(stmt.finallyBlock, req, sw) : GOES_ON;
    if (f.flow !== "goes-on") return f;
    const t = flowOf(stmt.tryBlock, req, sw);
    const c = stmt.catchClause ? flowOf(stmt.catchClause.block, req, sw) : { flow: "leaves" as Flow };
    if (t.via && c.flow === "leaves") return marked(t, f);
    return marked(t.flow === "breaks" || c.flow === "breaks" ? BREAKS : t.flow === "leaves" && c.flow === "leaves" ? t : GOES_ON, f, c, { ...t, flow: "goes-on" });
  }
  if (ts.isSwitchStatement(stmt)) {
    const clauses = stmt.caseBlock.clauses;
    const on = switchOn(stmt, true);
    // On the method: from the clause the request enters, through the ones it
    // falls into, the first statement that leaves decides; one that may break
    // out of this switch makes it go on.
    const entry = on === "method" ? entryOf(stmt, req.method) : null;
    if (entry !== null) {
      const r = entry < 0 ? GOES_ON : listFlow(clauses.slice(entry).flatMap((c) => [...c.statements]), req, stmt);
      return r.flow === "breaks" ? marked(GOES_ON, r) : r;
    }
    // Otherwise it leaves when it has a default and every clause, falling
    // through to the next, leaves: browser.ts /interact, topics.ts
    // /api/command. No clause names the path, so the if around it is the
    // winner. Each clause is read once, from the last one up.
    const tails: Outcome[] = [];
    let tail = GOES_ON;
    for (let i = clauses.length - 1; i >= 0; i--) {
      const own = listFlow(clauses[i]!.statements, req, stmt);
      tails[i] = tail = own.flow === "goes-on" ? marked(tail, own) : own;
    }
    if (clauses.some(ts.isDefaultClause) && tails.every((r) => r.flow === "leaves")) return marked({ flow: "leaves" }, ...tails);
    // On the method read some other way, or with a label before the match it
    // cannot read: which clause runs is unknown, so one that leaves makes
    // leaving depend on the method.
    return on && tails.some((r) => r.flow === "leaves") ? { flow: "goes-on", method: true } : marked(GOES_ON, ...tails);
  }
  // Anything else (loops, labels, declarations, calls) may leave, but does not
  // have to. A break in it that ends the switch being followed may make that
  // switch go on; a call that checks the method may throw on it.
  if (sw && breaksOut([stmt])) return BREAKS;
  const call = ts.isExpressionStatement(stmt) ? unwrap(stmt.expression) : null;
  return call && ts.isCallExpression(call) && checksMethod(call) ? { flow: "goes-on", method: true } : GOES_ON;
}

/**
 * `if (<test of r>) return r;`, or a block that ends with `return r` and has
 * no other way out (`if (r) { log("sub answered"); return r; }`), where `r`
 * holds what a sub-router answered and the condition tests that answer and
 * nothing else the file declares (`r`, `r !== null`, `r instanceof Response`,
 * `r?.ok`): it passes that answer on. A sub-router's answer is a call that is
 * handed the request of the function `stmt` runs in (see handsRequest) and
 * does not check the method, or such answers chained with `||` or `??`,
 * `null` among them (`(await a(req, url, pathname, method)) || (await
 * b(...))`, the chain server/route-table.ts replaces). A call handed the method and no request
 * (`methodGuard(method, WRITE_METHODS)`) routes no path: its answer may be a
 * refusal.
 */
function passesOn(stmt: ts.IfStatement): boolean {
  const body = ts.isBlock(stmt.thenStatement) ? stmt.thenStatement.statements : [stmt.thenStatement];
  const last = body[body.length - 1];
  const r = last && ts.isReturnStatement(last) && last.expression ? unwrap(last.expression) : null;
  if (!r || !ts.isIdentifier(r) || body.slice(0, -1).some(jumps)) return false;
  if (namesIn(stmt.expression).some((n) => n.text !== r.text && bindingOf(n) !== null)) return false;
  const fn = ts.findAncestor(stmt, ts.isFunctionLike);
  const answer = (x: ts.Node): boolean => {
    const n = unwrap(x);
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.BarBarToken || n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return answer(n.left) && answer(n.right);
    return n.kind === ts.SyntaxKind.NullKeyword || (ts.isCallExpression(n) && handsRequest(n, fn) && !checksMethod(n));
  };
  const init = initOf(r);
  return !!init && answer(init);
}

/** `job.method`, `{ method: "HEAD" }`, `{ method() {} }`: the name of a field, not a name that is read. */
function isFieldName(id: ts.Identifier): boolean {
  return (ts.isPropertyAccessExpression(id.parent) || ts.isPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent)) && id.parent.name === id;
}

/** The names `node` reads, fields aside. */
function namesIn(node: ts.Node, out: ts.Identifier[] = []): ts.Identifier[] {
  if (ts.isIdentifier(node)) { if (!isFieldName(node)) out.push(node); } else ts.forEachChild(node, (c) => { namesIn(c, out); });
  return out;
}

/**
 * Does `node` hand on the request other than its method: a parameter of `fn`
 * (not of the factory around it: `ctx.methodGuard(method, WRITES)`) that is
 * not the method (`req`, `url`, `pathname`), anywhere in it (`sub({ req, url
 * })`, `sub(req, url, method).catch(() => null)`), not just its `req.method`.
 */
function handsRequest(node: ts.Node, fn: ts.Node | undefined): boolean {
  return namesIn(node).some((n) => !!fn && paramOf(n) === fn && n.text !== "method" && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === "method"));
}

/** The methods a request can have, as a call that checks one names them. */
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** The first words of the name of a call that fails on what it is handed: `assertWrite`, `require_post`, `allowMethods`, `throwUnlessWrite`. */
const CHECK_VERBS = new Set(["assert", "require", "ensure", "check", "verify", "validate", "expect", "guard", "reject", "deny", "forbid", "only", "must", "allow", "throw"]);

/**
 * A call that may refuse the method. It is handed the method (`method`, or a
 * name that holds it) and either a method name, alone or in an array
 * (`requireMethod(method, "POST")`, `allowMethods(method, ["GET", "HEAD"])`),
 * which it compares the method with, or the first word of its name is one of
 * CHECK_VERBS (`assertWrite(method)`, `ctx.onlyReads(method)`): such a call
 * throws or answers a refusal for the methods it does not accept. Nothing
 * else: a log, a trace or a metric handed the method refuses nothing, its
 * tags included (`log("REQ", method)`, `metrics.increment("HTTP", method)`
 * name no method), nor does a call handed the request but not its method
 * (`requireUser(req)`). The cost: a log named for a check (`checkLatency(method,
 * t0)`) leaves the method unknown where it runs.
 */
function checksMethod(call: ts.CallExpression): boolean {
  if (!call.arguments.some((a) => isMethodValue(a))) return false;
  const called = call.expression;
  const name = ts.isIdentifier(called) ? called.text : ts.isPropertyAccessExpression(called) ? called.name.text : "";
  const names = (a: ts.Node): boolean => {
    const n = unwrap(a);
    return ts.isStringLiteralLike(n) ? HTTP_METHODS.has(n.text) : ts.isArrayLiteralExpression(n) && n.elements.some(names);
  };
  return CHECK_VERBS.has(name.split(/(?=[A-Z])|_/)[0]!) || call.arguments.some(names);
}

/** `method === "X"` (or `!==`) in `expr`, with X as written. */
function methodTests(expr: ts.Node, ops: Set<ts.SyntaxKind>): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isBinaryExpression(n) && ops.has(n.operatorToken.kind)) {
      const lit = isReq(n.left, "method") ? literalOf(n.right) : isReq(n.right, "method") ? literalOf(n.left) : null;
      if (lit) out.push(lit);
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return out;
}

/** The methods a request can have that `node` names: upper case, as a request's GET or POST always is. */
function namedMethods(node: ts.Node): string[] {
  const out = new Set(methodTests(node, new Set([...EQ, ...NOT_EQUAL])).filter((m) => /^[A-Z]+$/.test(m)));
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isCaseClause(n) && switchOn(n.parent.parent) === "method") {
      const lit = literalOf(n.expression);
      if (lit && /^[A-Z]+$/.test(lit)) out.add(lit);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...out];
}

/** `json(body)` or `new Response(body)`: an answer with the default status. Anything else may refuse. */
function servingAnswer(expr: ts.Node | null): boolean {
  const e = expr && unwrap(expr);
  if (e && ts.isNewExpression(e)) return ts.isIdentifier(e.expression) && e.expression.text === "Response" && (e.arguments?.length ?? 0) <= 1;
  if (!e || !ts.isCallExpression(e) || e.arguments.length !== 1) return false;
  return (ts.isIdentifier(e.expression) ? e.expression.text : ts.isPropertyAccessExpression(e.expression) ? e.expression.name.text : "") === "json";
}

/** `return json(body)` or `return new Response(body)` is how the walk ended. */
function serving(o: Outcome): boolean {
  return servingAnswer(o.exit && ts.isReturnStatement(o.exit) ? o.exit.expression ?? null : null);
}

/**
 * Did the body, followed for `m`, refuse it: it left by something that may
 * refuse (`return errorResponse(405, ...)`, a throw) that the methods the code
 * does not name leave by too ("*", followed from the top), under a test of the
 * method that is not `m`'s own branch (`if (method !== "POST") return 405`,
 * `if (!ok) return 405` after `const ok = method === "POST"`, `default: return
 * 405` of a switch `m` enters there). The exit `m` has of its own is its
 * answer, whatever it is: `case "GET": case "HEAD": return new Response(x, {
 * headers })`, `if (isRead) return serveFile(path)` after `const isRead =
 * method === "GET"`. A conditional answer gives `m` the branch its test picks
 * (`return method === "POST" ? json(x) : errorResponse(405)`). Only that tells
 * a nested refusal from a nested branch that does not take `m` (`if (ready) {
 * if (method === "DELETE") return json({}); } return handle(req)` serves GET).
 */
function refusedByMethod(walk: Outcome, statements: readonly ts.Statement[], path: string, m: string, star: Outcome): boolean {
  const exit = walk.flow === "leaves" ? walk.exit : undefined;
  if (!exit || serving(walk)) return false;
  let answer = ts.isReturnStatement(exit) && exit.expression ? unwrap(exit.expression) : null;
  while (answer && ts.isConditionalExpression(answer) && readsMethod(answer.condition)) {
    const picked = truthOf(answer.condition, { path, method: m }).v;
    if (picked === null) return true;
    answer = unwrap(picked ? answer.whenTrue : answer.whenFalse);
    if (!ts.isConditionalExpression(answer)) return !servingAnswer(answer);
  }
  if (star.flow !== "leaves" || star.exit !== exit) return false;
  // The tests the exit sits under, up to the body's own statement that holds it.
  const top = statements.find((s) => s.pos <= exit.pos && exit.end <= s.end);
  for (let n: ts.Node = exit; top && n !== top; ) {
    n = n.parent;
    if (ts.isIfStatement(n) && readsMethod(n.expression) && !methodTests(n.expression, EQ).includes(m)) return true;
    if (ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      // `m` named by its own label is served by that clause, also when it falls into the default.
      const entry = switchOn(n.parent.parent) === "method" ? entryOf(n.parent.parent, m) : null;
      if (switchOn(n.parent.parent) && !(entry !== null && entry >= 0 && ts.isCaseClause(n.parent.clauses[entry]!))) return true;
    }
  }
  return false;
}

/**
 * The methods a route body serves for `path`. Its top statements name the
 * ones it serves: a refusal (`if (method !== "POST" && method !== "DELETE")
 * return ...` serves POST and DELETE), a switch on the method, or `if
 * (method === "X")` branches. A method they do not name is not served,
 * whatever the body returns for it: a trailing `return json({ error })` is a
 * refusal with a 200 as often as a list (`if (method === "POST") return
 * json(x); return json({ error: "POST only" })`), and the check cannot tell
 * them apart. A body whose top statements name no method serves them all, as
 * main reads it: a test of the method nested in an `if`, a block, a try, a
 * call or a const restricts nothing (`if (ready) { if (method === "DELETE")
 * return ...; } return json(list)`), unless it refuses the method (see
 * refusedByMethod). An `if` whose condition is false for this path whatever
 * the method is about another path (the guard of account.ts:71 hands its
 * block to four). None is served when the body, followed for it, meets a read
 * of the method this check cannot evaluate (`if (!READ.has(method)) return
 * 405`): unknown.
 */
function bodyServes(statements: readonly ts.Statement[], path: string): (m: string) => boolean {
  const named: string[] = [];
  for (const s of statements) {
    if (ts.isIfStatement(s)) {
      const refused = methodTests(s.expression, NOT_EQUAL);
      const tested = [...methodTests(s.expression, EQ), ...refused];
      if ([...tested, "*"].every((m) => truthOf(s.expression, { path, method: m }).v === false)) continue;
      named.push(...tested);
    }
    const on = ts.isSwitchStatement(s) && switchOn(s);
    // A label that cannot be read still restricts: "?" serves no method.
    if (on) for (const c of s.caseBlock.clauses) if (ts.isCaseClause(c)) named.push((on === "method" && literalOf(c.expression)) || "?");
  }
  let star: Outcome | undefined;
  return (m) => {
    const walk = listFlow(statements, { path, method: m });
    return !walk.method && (named.length > 0 ? named.includes(m) : !refusedByMethod(walk, statements, path, m, (star ??= listFlow(statements, { path, method: "*" }))));
  };
}

/**
 * Does the request run `clause` of a switch on its method: it enters there,
 * or above and falls in through empty clauses (one with a statement may
 * never fall through, `case "GET": fail(405);`: unknown). A label
 * before the match that cannot be read, or a switch that reads the method
 * some other way, runs for no method we can name.
 */
function runsClause(clause: ts.CaseClause | ts.DefaultClause, req: Req): boolean {
  const sw = clause.parent.parent;
  const clauses = clause.parent.clauses;
  const at = clauses.indexOf(clause);
  const entry = switchOn(sw) === "method" ? entryOf(sw, req.method) : null;
  if (entry === null || entry < 0 || entry > at) return false;
  return clauses.slice(entry, at).every((c) => !c.statements.length);
}

/** A return, throw, break or continue in `node`, outside the functions it declares. */
function jumps(node: ts.Node): boolean {
  return ts.isReturnStatement(node) || ts.isThrowStatement(node) || ts.isBreakStatement(node) || ts.isContinueStatement(node)
    || (!ts.isFunctionLike(node) && !!ts.forEachChild(node, (c) => jumps(c) || undefined));
}

/** A function declared to answer a boolean or a fixed set of values (`: boolean`, `: "public" | "private"`): a predicate, not a router. */
function answersValue(fn: ts.SignatureDeclaration): boolean {
  const value = (t: ts.TypeNode): boolean => t.kind === ts.SyntaxKind.BooleanKeyword || ts.isLiteralTypeNode(t) || (ts.isUnionTypeNode(t) && t.types.every(value));
  return !!fn.type && value(fn.type);
}

/** `return true` or `return false`, alone or in a block: the answer of a predicate. */
function answersBoolean(stmt: ts.Statement): boolean {
  const body = ts.isBlock(stmt) && stmt.statements.length === 1 ? stmt.statements[0]! : stmt;
  const e = ts.isReturnStatement(body) && body.expression ? unwrap(body.expression) : null;
  return e?.kind === ts.SyntaxKind.TrueKeyword || e?.kind === ts.SyntaxKind.FalseKeyword;
}

/** `pathname === "/x"` (or `!==`) reached through `&&`, `||` and parentheses only. */
function pathLiterals(expr: ts.Node, ops: Set<ts.SyntaxKind>): string[] {
  const n = unwrap(expr);
  if (!ts.isBinaryExpression(n)) return [];
  const op = n.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) return [...pathLiterals(n.left, ops), ...pathLiterals(n.right, ops)];
  if (!ops.has(op)) return [];
  const lit = isReq(n.left, "pathname") ? literalOf(n.right) : isReq(n.right, "pathname") ? literalOf(n.left) : null;
  return lit === null ? [] : [lit];
}

/** The methods of a finding: null (any) when every method there is, "*" included, is in it. */
function methodLabel(ms: string[], all: string[]): string[] | null {
  return ms.includes("*") && all.every((m) => ms.includes(m)) ? null : [...ms].sort();
}

/** Literal routes that a statement running before them, in the same function, always answers. */
export function findInnerShadows(source: string, file: string, router: string): Overlap[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const out: Overlap[] = [];

  const check = (lit: ts.IfStatement, value: string, guard: boolean) => {
    // What runs before the literal, outer blocks first, and the conditions it sits under.
    const before: ts.Statement[] = [];
    const under: Array<{ cond: ts.Expression; then: boolean }> = [];
    const cases: Array<ts.CaseClause | ts.DefaultClause> = [];
    let child: ts.Node = lit;
    let fn: ts.Node = sf;
    for (let n = lit.parent; n; child = n, n = n.parent) {
      if (ts.isFunctionLike(n)) { fn = n; break; }
      if (ts.isIfStatement(n)) under.push({ cond: n.expression, then: child === n.thenStatement });
      // The body of `while (cond)` or `for (; cond;)` runs only when cond holds.
      if ((ts.isWhileStatement(n) || ts.isForStatement(n)) && n.statement === child) {
        const cond = ts.isWhileStatement(n) ? n.expression : n.condition;
        if (cond) under.push({ cond, then: true });
      }
      if ((ts.isCaseClause(n) || ts.isDefaultClause(n)) && switchOn(n.parent.parent)) cases.push(n);
      const list = statementsOf(n);
      if (list) before.unshift(...list.slice(0, list.indexOf(child as ts.Statement)));
    }
    if (ts.isFunctionLike(fn) && answersValue(fn)) return;
    const siblings = statementsOf(lit.parent);
    const body = guard ? (siblings ? siblings.slice(siblings.indexOf(lit) + 1) : []) : ts.isBlock(lit.thenStatement) ? lit.thenStatement.statements : [lit.thenStatement];
    const bodyServed = bodyServes(body, value);
    const serves = (m: string) => {
      const req = { path: value, method: m };
      const own = truthOf(lit.expression, req);
      if (own.method || (guard ? own.v === true : own.v === false)) return false;
      if (!bodyServed(m) || cases.some((c) => !runsClause(c, req))) return false;
      return under.every((u) => {
        const t = truthOf(u.cond, req);
        return !t.method && t.v !== !u.then;
      });
    };
    const pool = [...namedMethods((ts.isFunctionLike(fn) && (fn as ts.FunctionLikeDeclaration).body) || sf), "*"];
    const served = pool.filter(serves);

    const winners = new Map<ts.Statement, { via: Via; methods: string[] }>();
    for (const m of served) {
      const req: Req = { path: value, method: m, before: true };
      const outs = before.map((s) => ({ s, r: flowOf(s, req) }));
      // A statement whose leaving depends on a read of the method this check
      // cannot evaluate may be a gate: up to the first that leaves, whether
      // the request gets there is unknown; after it, whether the literal is
      // meant for this method is, unless the literal names it.
      const first = outs.findIndex((x) => x.r.flow === "leaves");
      const named = methodTests(lit.expression, guard ? NOT_EQUAL : EQ).includes(m);
      if (outs.some((x, i) => x.r.method && (i <= first || !named))) continue;
      const leaving = outs.filter((x) => x.r.flow === "leaves");
      // The first that leaves wins, unless a gate anywhere before the literal
      // means this method never reaches the literal.
      if (!leaving.length || leaving.some((x) => !x.r.via)) continue;
      const { s, r } = leaving[0];
      const at = r.at ?? s;
      const w = winners.get(at) ?? { via: r.via!, methods: [] };
      w.methods.push(m);
      winners.set(at, w);
    }
    for (const [s, w] of winners) {
      const shared = methodLabel(w.methods, pool);
      out.push({
        prior: { router, file, line: lineOf(s), kind: w.via.kind, value: w.via.value, methods: shared },
        later: { router, file, line: lineOf(lit), kind: "exact", value, methods: methodLabel(served, pool) },
        sample: value,
        methods: shared,
      });
    }
  };

  const visit = (n: ts.Node) => {
    if (ts.isIfStatement(n) && !answersBoolean(n.thenStatement)) {
      const guard = onlyReturnsNull(n.thenStatement);
      for (const value of new Set(pathLiterals(n.expression, guard ? NOT_EQUAL : EQ))) check(n, value, guard);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// --- the real routers -----------------------------------------------------------

/** One source file the boot reads routers from: server.ts and the stage modules under server/boot/. */
interface BootSource { path: string; src: string }

/** Router variable in the boot sources -> factory source file. */
function routerFiles(sources: BootSource[], order: string[]): Map<string, string> {
  const imports = new Map<string, string>();
  for (const { path, src } of sources) {
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(\.{1,2}\/[^"]+)"/g)) {
      for (const name of m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!.trim()).filter(Boolean)) imports.set(name, resolve(dirname(path), m[2]));
    }
  }
  const allSrc = sources.map((s) => s.src).join("\n");
  const out = new Map<string, string>();
  for (const name of order) {
    const def = allSrc.match(new RegExp(`const ${name} = (?:[^;]*?\\? )?(create\\w+)\\(`));
    const spec = def && imports.get(def[1]);
    if (!spec) throw new Error(`check-route-shadowing: cannot find the factory of ${name} in server.ts or server/boot/`);
    out.set(name, resolveTs(spec));
  }
  return out;
}

/** server.ts plus every stage module under server/boot/: since the boot was split, the routers are built there. */
function readBootSources(): BootSource[] {
  const out: BootSource[] = [{ path: join(ROOT, "server.ts"), src: readFileSync(join(ROOT, "server.ts"), "utf8") }];
  const dir = join(ROOT, "server", "boot");
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts")).sort()) {
      out.push({ path: join(dir, f), src: readFileSync(join(dir, f), "utf8") });
    }
  }
  return out;
}

function resolveTs(base: string): string {
  for (const f of [base, `${base}.ts`, join(base, "index.ts")]) if (existsSync(f) && f.endsWith(".ts")) return f;
  throw new Error(`check-route-shadowing: cannot resolve ${base}`);
}

/** The file plus the files of every sub-router factory it imports, transitively. */
function withSubRouters(file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const src = readFileSync(file, "utf8");
  const out = [file];
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"(\.{1,2}\/[^"]+)"/g)) {
    if (!/\bcreate\w*Rout(?:er|es)\b/.test(m[1])) continue;
    out.push(...withSubRouters(resolveTs(join(dirname(file), m[2])), seen));
  }
  return out;
}

export interface KnownOverlap {
  prior: string;
  later: string;
  sample: string;
  /** The methods of the overlap, when the entry is about those only: another method on the same path is a new finding. */
  methods?: string[];
  why: string;
}

/**
 * Reviewed overlaps. Each one names the two routers and the sample path the
 * check builds (and the methods, for an entry about those only), so the entry
 * stops matching (and fails the run) when the code it describes changes.
 */
export const KNOWN: KnownOverlap[] = [];

/** The KNOWN entry an overlap is: same routers, same sample, and the same methods when the entry names them. */
export function knownFor(o: Overlap, known: KnownOverlap[]): KnownOverlap | undefined {
  const same = (a: string[], b: string[] | null) => !!b && a.length === b.length && a.every((m) => b.includes(m));
  return known.find((k) => k.prior === o.prior.router && k.later === o.later.router && k.sample === o.sample && (!k.methods || same(k.methods, o.methods)));
}

/**
 * KNOWN entries that matched nothing. On the real tree (no ROUTE_SHADOWING_ROOT
 * in `env`) every one of them is judged: a router renamed or gone leaves its
 * entries stale. On another tree (the bench of the test file) only the
 * entries about routers that tree has, because KNOWN is global.
 */
export function staleKnown(known: KnownOverlap[], used: Set<KnownOverlap>, order: string[], env: Record<string, string | undefined> = process.env): KnownOverlap[] {
  const strict = !env.ROUTE_SHADOWING_ROOT;
  return known.filter((k) => !used.has(k) && (strict || (order.includes(k.prior) && order.includes(k.later))));
}

function fmt(c: Claim): string {
  return `${c.router} ${relative(ROOT, c.file)}:${c.line} ${c.methods?.join("|") ?? "ANY"} ${c.kind} ${c.value}`;
}

function main(): number {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--all");
  if (unknown.length) {
    console.error(`check-route-shadowing: unknown argument(s) ${unknown.join(" ")}; the only option is --all`);
    return 2;
  }
  const all = args.includes("--all");
  const order = routerOrder();
  const files = routerFiles(readBootSources(), order);
  const claimsByRouter = new Map<string, Claim[]>();
  const inner: Overlap[] = [];
  let opaque = 0;

  for (const [router, file] of files) {
    const claims: Claim[] = [];
    for (const f of withSubRouters(file)) {
      const src = readFileSync(f, "utf8");
      const r = extractClaims(src, f, router);
      claims.push(...r.claims);
      opaque += r.opaque;
      inner.push(...findInnerShadows(src, f, router));
    }
    claimsByRouter.set(router, claims);
  }

  const cross = findOverlaps(claimsByRouter, order);
  const overlaps = [...cross.overlaps, ...inner];
  const unsampled = cross.unsampled;
  const total = [...claimsByRouter.values()].reduce((n, c) => n + c.length, 0);

  if (all) for (const r of order) for (const c of claimsByRouter.get(r) ?? []) console.log(`claim  ${fmt(c)}`);

  const used = new Set<KnownOverlap>();
  const fresh: Overlap[] = [];
  for (const o of overlaps) {
    const k = knownFor(o, KNOWN);
    if (k) used.add(k);
    else fresh.push(o);
  }
  const stale = staleKnown(KNOWN, used, order);

  console.log(`check-route-shadowing: ${order.length} routers, ${total} claims, ${overlaps.length} overlaps (${overlaps.length - fresh.length} known), ${unsampled.length} claims without a sample, ${opaque} opaque path reads (endsWith/includes/split)`);
  for (const c of unsampled) console.log(`  no sample: ${fmt(c)}`);
  for (const o of fresh) {
    console.log(`\nOVERLAP ${o.methods?.join("|") ?? "ANY"} ${o.sample}`);
    console.log(`  wins:   ${fmt(o.prior)}`);
    console.log(`  hidden: ${fmt(o.later)}`);
  }
  for (const k of stale) console.log(`\nSTALE known overlap (no longer found): ${k.prior} over ${k.later} at ${k.sample}`);
  if (fresh.length || stale.length) {
    console.log(`\n✗ ${fresh.length} unreviewed overlap(s), ${stale.length} stale KNOWN entr(y/ies). Review each: move the route, narrow the predicate, or add it to KNOWN in scripts/check-route-shadowing.ts with the reason.`);
    return 1;
  }
  console.log("✓ no unreviewed overlap, between routers or inside one");
  return 0;
}

if (import.meta.main) process.exit(main());
