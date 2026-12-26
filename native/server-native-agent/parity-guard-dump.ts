/** `unbash`'s tree in the shape `src/shell/dump.rs` writes it. */
import { parse, type Node, type Script, type Word, type WordPart } from "unbash";

type J = unknown;
const n = <T>(v: T | undefined | null): T | null => (v === undefined || v === null ? null : v);

const parts = (p: WordPart[] | undefined): J => (p ? p.map(part) : null);

function part(p: any): J {
  const head = [p.type, p.text];
  switch (p.type) {
    case "Literal": case "SingleQuoted": case "AnsiCQuoted": return [...head, p.value];
    case "DoubleQuoted": case "LocaleString": return [...head, parts(p.parts)];
    case "SimpleExpansion": return head;
    case "ParameterExpansion":
      return [...head, p.parameter, n(p.index), parts(p.indexParts), !!p.indirect, !!p.length, n(p.operator),
        word(p.operand), word(p.slice?.offset), word(p.slice?.length), word(p.replace?.pattern), word(p.replace?.replacement)];
    case "CommandExpansion": return [...head, p.script ? script(p.script) : null];
    case "ProcessSubstitution": return [...head, p.operator, p.script ? script(p.script) : null];
    case "ArithmeticExpansion": return [...head, arith(p.expression)];
    case "ExtendedGlob": return [...head, p.operator, p.pattern, parts(p.parts)];
    case "BraceExpansion": return [...head, parts(p.parts)];
    default: throw new Error(`part ${p.type}`);
  }
}

function arith(e: any): J {
  if (!e) return null;
  const at = [e.pos, e.end];
  switch (e.type) {
    case "ArithmeticBinary": return [...at, "bin", e.operator, arith(e.left), arith(e.right)];
    case "ArithmeticUnary": return [...at, "un", e.operator, e.prefix, arith(e.operand)];
    case "ArithmeticTernary": return [...at, "ter", arith(e.test), arith(e.consequent), arith(e.alternate)];
    case "ArithmeticGroup": return [...at, "group", arith(e.expression)];
    case "ArithmeticWord": return [...at, "word", e.value, parts(e.parts)];
    case "ArithmeticCommandExpansion": return [...at, "cmd", e.text, e.script ? script(e.script) : null];
    default: throw new Error(`arith ${e.type}`);
  }
}

function word(w: Word | undefined): J {
  return w ? [w.pos, w.end, w.text, w.value, parts(w.parts)] : null;
}
const words = (w: Word[]): J => w.map(word);

const redirects = (rs: any[]): J =>
  rs.map((r) => [r.pos, r.end, r.operator, word(r.target), r.fileDescriptor !== undefined, n(r.variableName), n(r.content), !!r.heredocQuoted, word(r.body)]);

function node(x: any): J {
  if (x === undefined || x === null) return null;
  const head = [x.type, x.pos, x.end];
  switch (x.type) {
    case "Statement": return ["Statement", x.pos, x.end, !!x.background, node(x.command), redirects(x.redirects)];
    case "CompoundList": return [...head, x.commands.map(node)];
    case "Command":
      return [...head, word(x.name),
        x.prefix.map((a: any) => [a.pos, a.end, a.text, n(a.name), word(a.value), !!a.append, n(a.index), parts(a.indexParts), a.array ? words(a.array) : null]),
        words(x.suffix), redirects(x.redirects)];
    case "Pipeline": return [...head, !!x.negated, !!x.time, x.commands.map(node)];
    case "AndOr": return [...head, x.operators, x.commands.map(node)];
    case "If": return [...head, node(x.clause), node(x.then), node(x.else)];
    case "For": case "Select": return [...head, word(x.name), words(x.wordlist), node(x.body)];
    case "ArithmeticFor": return [...head, arith(x.initialize), arith(x.test), arith(x.update), node(x.body)];
    case "While": return [...head, x.kind, node(x.clause), node(x.body)];
    case "Function": return [...head, word(x.name), node(x.body), redirects(x.redirects)];
    case "Subshell": case "BraceGroup": return [...head, node(x.body)];
    case "Case": return [...head, word(x.word), x.items.map((i: any) => [i.pos, i.end, words(i.pattern), node(i.body), n(i.terminator)])];
    case "Coproc": return [...head, word(x.name), node(x.body), redirects(x.redirects)];
    case "TestCommand": return [...head, test(x.expression)];
    case "ArithmeticCommand": return [...head, arith(x.expression)];
    default: throw new Error(`node ${x.type}`);
  }
}

function test(e: any): J {
  const at = [e.pos, e.end];
  switch (e.type) {
    case "TestUnary": return [...at, "unary", e.operator, word(e.operand)];
    case "TestBinary": return [...at, "binary", e.operator, word(e.left), word(e.right)];
    case "TestLogical": return [...at, e.operator, test(e.left), test(e.right)];
    case "TestNot": return [...at, "not", test(e.operand)];
    case "TestGroup": return [...at, "group", test(e.expression)];
    default: throw new Error(`test ${e.type}`);
  }
}

function script(s: Script): J {
  return ["Script", s.pos, s.end, s.commands.map(node), (s.errors ?? []).map((e) => [e.pos, e.message])];
}

export function dumpParse(source: string): J {
  // Through JSON, so both sides compare what JSON can say.
  return JSON.parse(JSON.stringify(script(parse(source))));
}
