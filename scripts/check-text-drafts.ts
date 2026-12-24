#!/usr/bin/env bun
/**
 * Every free-text field the app mounts keeps a persistent draft, or says why
 * not. A field passes when its `value` comes from `useTextDraft` or `useReplyDraft`
 * (a draft handed over through props is not seen:
 * declare it); otherwise `text-draft-exceptions.json` names it with a reason.
 * Only files reachable from the client entry are scanned, so a screen is
 * checked from the day it is wired.
 *
 *   bun run check:text-drafts                 the app
 *   bun run check:text-drafts <entry.tsx>     from another entry (a probe)
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

const ROOT = resolve(import.meta.dir, '..');
const ENTRY = 'client/src/main.tsx';
const EXCEPTIONS = 'scripts/text-draft-exceptions.json';

const TAGS = new Set(['input', 'textarea', 'TextField', 'TextArea']);
const NOT_TEXT = new Set(['checkbox', 'radio', 'file', 'hidden', 'number', 'date', 'time', 'datetime-local', 'range', 'color', 'password', 'search', 'email', 'tel', 'url', 'submit', 'button']);
const DRAFT_HOOKS = new Set(['useTextDraft', 'useReplyDraft']);

export interface Field {
  file: string;
  line: number;
  /** The source of its `value` (or of `defaultValue`, `ref`), what an exception names. */
  field: string;
  drafted: boolean;
}

function attribute(node: ts.JsxOpeningLikeElement, name: string): ts.JsxAttribute | undefined {
  return node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === name);
}

function literal(attr: ts.JsxAttribute | undefined): string | null {
  const init = attr?.initializer;
  if (!init) return null;
  if (ts.isStringLiteral(init)) return init.text;
  return ts.isJsxExpression(init) && init.expression && ts.isStringLiteralLike(init.expression) ? init.expression.text : null;
}

function expression(attr: ts.JsxAttribute | undefined): string | null {
  const init = attr?.initializer;
  if (!init) return null;
  if (ts.isStringLiteral(init)) return JSON.stringify(init.text);
  return ts.isJsxExpression(init) && init.expression ? init.expression.getText().replace(/\s+/g, ' ') : null;
}

/** A conditional `readOnly` still takes writing: only a constant one is skipped. */
function alwaysReadOnly(node: ts.JsxOpeningLikeElement): boolean {
  const attr = attribute(node, 'readOnly');
  return !!attr && (!attr.initializer || attr.initializer.getText() === '{true}');
}

const binds = (name: ts.BindingName, wanted: string): boolean =>
  ts.isIdentifier(name) ? name.text === wanted : name.elements.some((e) => ts.isBindingElement(e) && binds(e.name, wanted));

/**
 * Whether `name`, read where `node` stands, is the value of a draft hook. The
 * NEAREST declaration decides: a same-named one in another component of the
 * file says nothing about this field.
 */
function isDrafted(node: ts.Node, name: string): boolean {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => binds(p.name, name))) return false;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!binds(declaration.name, name)) continue;
        const init = declaration.initializer;
        if (!init || !ts.isCallExpression(init) || !DRAFT_HOOKS.has(init.expression.getText())) return false;
        const first = ts.isArrayBindingPattern(declaration.name) ? declaration.name.elements[0] : undefined;
        return !!first && ts.isBindingElement(first) && binds(first.name, name);
      }
    }
  }
  return false;
}

/** The free-text fields of one source file. */
export function scanSource(file: string, code: string): Field[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fields: Field[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      const editable = attribute(node, 'contentEditable');
      const free = (TAGS.has(tag) || (editable && literal(editable) !== 'false'))
        && !NOT_TEXT.has(literal(attribute(node, 'type')) ?? '')
        && !['numeric', 'decimal'].includes(literal(attribute(node, 'inputMode')) ?? '')
        && !alwaysReadOnly(node);
      if (free) {
        const value = expression(attribute(node, 'value'));
        const field = value ?? expression(attribute(node, 'defaultValue')) ?? expression(attribute(node, 'ref')) ?? tag;
        fields.push({
          file,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          field,
          drafted: value !== null && isDrafted(node, value.split(/[^\w$]/)[0]),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return fields;
}

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = join(dirname(from), spec);
  return [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts')]
    .find((p) => /\.tsx?$/.test(p) && existsSync(p)) ?? null;
}

/** The fields of every file reachable from `entry`, static and dynamic imports. */
export function scanFrom(entry: string, root = ROOT): Field[] {
  const queue = [resolve(root, entry)];
  const seen = new Set(queue);
  const fields: Field[] = [];
  while (queue.length) {
    const path = queue.pop()!;
    const code = readFileSync(path, 'utf8');
    if (path.endsWith('.tsx')) fields.push(...scanSource(relative(root, path).replaceAll('\\', '/'), code));
    for (const imported of ts.preProcessFile(code, true, true).importedFiles) {
      const next = resolveImport(path, imported.fileName);
      if (next && !seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  return fields;
}

/** A reason covers one field; several with the same value in a file state their count. */
export type Exceptions = Record<string, Record<string, string | { reason: string; count: number }>>;

export function findings(fields: Field[], exceptions: Exceptions): { bare: Field[]; stale: string[] } {
  const open = fields.filter((f) => !f.drafted);
  const seen = new Map<string, number>();
  for (const f of open) seen.set(`${f.file}  ${f.field}`, (seen.get(`${f.file}  ${f.field}`) ?? 0) + 1);
  // More fields than declared: all of them are named, no telling which is the new one.
  const bare = open.filter((f) => {
    const entry = exceptions[f.file]?.[f.field];
    const declared = !entry ? 0 : typeof entry === 'string' ? 1 : entry.count;
    return seen.get(`${f.file}  ${f.field}`)! > declared;
  });
  const used = new Set(open.map((f) => `${f.file}  ${f.field}`));
  const stale = Object.entries(exceptions)
    .flatMap(([file, entries]) => Object.keys(entries).map((field) => `${file}  ${field}`))
    .filter((key) => !used.has(key));
  return { bare, stale };
}

if (import.meta.main) {
  const probe = process.argv[2];
  const exceptions = JSON.parse(readFileSync(join(ROOT, EXCEPTIONS), 'utf8')) as Exceptions;
  const fields = scanFrom(probe ?? ENTRY);
  const { bare, stale } = findings(fields, exceptions);
  for (const f of bare) console.error(`${f.file}:${f.line}  no draft: ${f.field}`);
  // A probe walks only part of the app: every other entry would look stale.
  const dead = probe ? [] : stale;
  for (const key of dead) console.error(`${EXCEPTIONS}: stale entry ${key}`);
  if (bare.length || dead.length) {
    console.error(`\ncheck:text-drafts: keep the text with useTextDraft (client/src/hooks/useTextDraft.ts), or declare the field with its reason in ${EXCEPTIONS}.`);
    process.exit(1);
  }
  console.log(`check:text-drafts: ${fields.length} free-text fields, ${fields.filter((f) => f.drafted).length} drafted, the rest declared.`);
}
