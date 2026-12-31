/**
 * Sample values of every exported type, read from the TypeScript declarations
 * themselves, keys in declaration order (the order the Rust structs write).
 */
import { join, resolve } from "node:path";
import ts from "typescript";

export const ROOT = resolve(import.meta.dir, "../../..");

export type Mode = "full" | "min" | "null";

const FILES = [
  "shared/types.ts", "shared/project-types.ts", "shared/goal-types.ts", "shared/ask-class.ts", "shared/account.ts", "shared/agent-start-capability.ts", "shared/agent-tools.ts",
  "shared/agents-health.ts", "shared/connections.ts", "shared/friendship.ts", "shared/profile.ts", "shared/direct-endpoints.ts",
];

type Decl = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
const sources = FILES.map((f) => ts.createSourceFile(f, ts.sys.readFile(join(ROOT, f))!, ts.ScriptTarget.Latest, true));
export const declarations = new Map<string, Decl>();
for (const source of sources) {
  for (const node of source.statements) {
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && !declarations.has(node.name.text)) {
      declarations.set(node.name.text, node);
    }
  }
}

/** Types owned by another module: any JSON goes through them as it came. */
const OPAQUE = new Set(["ViewSpec"]);
const EXTERNAL: Record<string, string[]> = {
  STOP_CAUSES: stringArray("shared/ws-outbound.ts", "STOP_CAUSES"),
};

/** The literals of `export const NAME = [..] as const`. */
export function stringArray(file: string, name: string): string[] {
  const source = ts.createSourceFile(file, ts.sys.readFile(join(ROOT, file))!, ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (d.name.getText(source) !== name) continue;
      let value = d.initializer!;
      while (ts.isAsExpression(value)) value = value.expression;
      return (value as ts.ArrayLiteralExpression).elements.map((e) => (e as ts.StringLiteral).text);
    }
  }
  throw new Error(`no array ${name} in ${file}`);
}

export interface Field {
  name: string;
  optional: boolean;
  type: ts.TypeNode;
}

export function fieldsOf(members: ts.NodeArray<ts.TypeElement>): Field[] {
  return members.filter(ts.isPropertySignature).map((m) => ({
    name: (m.name as ts.Identifier | ts.StringLiteral).text,
    optional: !!m.questionToken,
    type: m.type!,
  }));
}

export function interfaceFields(decl: ts.InterfaceDeclaration): Field[] {
  const inherited = (decl.heritageClauses ?? []).flatMap((clause) =>
    clause.types.flatMap((t) => interfaceFields(declarations.get(t.expression.getText()) as ts.InterfaceDeclaration)));
  return [...inherited, ...fieldsOf(decl.members)];
}

const isNull = (t: ts.TypeNode) => ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword;

/** Runtime members a JSON value cannot carry, and the Rust type does not. */
const RUNTIME_ONLY = new Set(["abortController", "keptPanels", "liveToolTails", "replayedBlocks"]);

let counter = 0;

export function object(fields: Field[], mode: Mode, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (RUNTIME_ONLY.has(field.name)) continue;
    if (field.optional && (mode === "min" || depth > 4)) continue;
    const nullable = ts.isUnionTypeNode(field.type) && field.type.types.some(isNull);
    out[field.name] = nullable && mode !== "full" ? null : sample(field.type, mode, depth + 1);
  }
  return out;
}

/** The members of a union, aliases opened. */
export function variants(node: ts.TypeNode): ts.TypeNode[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(variants);
  if (ts.isParenthesizedTypeNode(node)) return variants(node.type);
  return [node];
}

export function sample(node: ts.TypeNode, mode: Mode, depth = 0): unknown {
  counter += 1;
  switch (node.kind) {
    case ts.SyntaxKind.StringKeyword: return `s ${counter} é"\\\n\u2028😀`;
    case ts.SyntaxKind.NumberKeyword: return [counter, 1.5, -3, 0, 1e21, 1e-7, 1700000000123][counter % 7];
    case ts.SyntaxKind.BooleanKeyword: return counter % 2 === 0;
    case ts.SyntaxKind.UnknownKeyword:
    case ts.SyntaxKind.AnyKeyword: return counter % 3 === 0 ? null : { z: [1, null, "x"], "10": 2.5, "2": { a: true } };
  }
  if (ts.isLiteralTypeNode(node)) {
    if (isNull(node)) return null;
    if (node.literal.kind === ts.SyntaxKind.TrueKeyword) return true;
    return (node.literal as ts.StringLiteral | ts.NumericLiteral).kind === ts.SyntaxKind.NumericLiteral
      ? Number((node.literal as ts.NumericLiteral).text)
      : (node.literal as ts.StringLiteral).text;
  }
  if (ts.isParenthesizedTypeNode(node)) return sample(node.type, mode, depth);
  if (ts.isUnionTypeNode(node)) {
    const options = variants(node).filter((t) => !isNull(t));
    return sample(options[counter % options.length]!, mode, depth);
  }
  if (ts.isArrayTypeNode(node)) return depth > 5 ? [] : [sample(node.elementType, mode, depth + 1), sample(node.elementType, mode, depth + 1)];
  if (ts.isTupleTypeNode(node)) return node.elements.map((e) => sample(e as ts.TypeNode, mode, depth + 1));
  if (ts.isTypeLiteralNode(node)) return object(fieldsOf(node.members), mode, depth);
  if (ts.isIndexedAccessTypeNode(node)) {
    const index = node.indexType.getText();
    if (index === "number") {
      const name = node.objectType.getText().replace(/^\(typeof (\w+)\)$/, "$1");
      const values = EXTERNAL[name] ?? stringArray(name.startsWith("GOAL_") ? "shared/goal-types.ts" : "shared/types.ts", name);
      return values[counter % values.length];
    }
    // `WakeEvent['source']`, `Topic['browserState']`
    const decl = declarations.get(node.objectType.getText())!;
    const members = ts.isInterfaceDeclaration(decl) ? interfaceFields(decl) : fieldsOf((decl.type as ts.TypeLiteralNode).members);
    return sample(members.find((f) => f.name === index.slice(1, -1))!.type, mode, depth);
  }
  if (ts.isTypeReferenceNode(node)) {
    const name = node.typeName.getText();
    const [first, second] = node.typeArguments ?? [];
    if (name === "T") return "job-without-agent"; // the generic of `HealthProblem`, a string
    if (name === "Record") return { b: sample(second!, mode, depth + 1), "10": sample(second!, mode, depth + 1), a: sample(second!, mode, depth + 1) };
    if (name === "Array") return [sample(first!, mode, depth + 1)];
    if (name === "Omit") {
      const dropped = variants(second!).map((t) => ((t as ts.LiteralTypeNode).literal as ts.StringLiteral).text);
      const decl = declarations.get(first!.getText()) as ts.InterfaceDeclaration;
      return object(interfaceFields(decl).filter((f) => !dropped.includes(f.name)), mode, depth);
    }
    if (OPAQUE.has(name)) return { view: "compare", title: "t", options: [] };
    if (name === "MovedOutputMark") return { detail: { content: 3 }, result: 5 };
    if (name === "STOP_CAUSES") return "user";
    if (name === "PersonAskClass") return stringArray("shared/ask-class.ts", "PERSON_ASK_CLASSES")[0];
    return ofType(name, mode, depth);
  }
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) return sample(node.type, mode, depth);
  throw new Error(`no sample for ${node.getText()}`);
}

export function ofType(name: string, mode: Mode, depth = 0): unknown {
  const decl = declarations.get(name);
  if (!decl) throw new Error(`unknown type ${name}`);
  return ts.isInterfaceDeclaration(decl) ? object(interfaceFields(decl), mode, depth) : sample(decl.type, mode, depth);
}
