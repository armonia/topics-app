#!/usr/bin/env bun
/**
 * EVERY FIELD A PERSON WRITES IN KEEPS A DRAFT, OR SAYS WHY NOT (CHAT-DRAFT-01).
 *
 * The app restarts and promises to lose nothing; a text held only in `useState`
 * breaks that promise. This gate reads every `<input>`, `<textarea>`,
 * `<TextField>`, `<TextArea>`, `<InlineTextArea>` and `contentEditable` of the
 * client and accepts a field only when:
 *   - its `value` comes from `useDraft` / `useTaskDraft` in the same component;
 *   - or its opening tag says `draft-held: <File> <how>`: the draft lives in
 *     that file, which the gate opens and checks;
 *   - or its opening tag says `draft-exempt: <reason>`;
 *   - or its type holds no sentence (number, date, search, checkbox...).
 * A password field bound to a draft is an error: secrets are never stored.
 *
 * OUT OF SCOPE: tests, the demo bundle, and `ui/` + `ui-gallery/`, the design
 * layer: its screens are not in the app, its primitives take the value from the
 * caller, which is checked where it uses them.
 *
 * Run: `bun run check:field-drafts`  (exit 1 listing each field)
 *      `bun run scripts/check-field-drafts.ts path/to/File.tsx …`  (scan those)
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { Glob } from "bun";
import ts from "typescript";

const ROOT = join(import.meta.dir, "..");
const SRC = "client/src";
const OUT_OF_SCOPE = /^client\/src\/(ui|ui-gallery|demo|test)\//;
const TEXT_TAGS = new Set(["input", "textarea", "TextField", "TextArea", "InlineTextArea"]);
/** Input types that never hold a sentence. `password` is also never stored. */
const NO_SENTENCE = new Set([
  "button", "checkbox", "color", "date", "datetime-local", "file", "hidden", "month",
  "number", "password", "radio", "range", "reset", "search", "submit", "time", "week",
]);
const DRAFT_HOOKS = new Set(["useDraft", "useTaskDraft"]);
/** What a file named by `draft-held:` must use to hold a draft. */
const HOLDS_A_DRAFT = /\b(useDraft|useTaskDraft|boardDrafts|writeAskDraft|saveDraft)\b/;
const MIN_REASON = 12;

export interface FieldHit {
  file: string;
  line: number;
  why: string;
}

function declares(name: ts.BindingName, wanted: string): boolean {
  if (ts.isIdentifier(name)) return name.text === wanted;
  return name.elements.some((e) => ts.isBindingElement(e) && declares(e.name, wanted));
}

/** Is `name`, as seen from `node`, the value of a draft hook? The nearest declaration decides. */
function fromDraftHook(node: ts.Node, name: string): boolean {
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => declares(p.name, name))) return false;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const d of statement.declarationList.declarations) {
        if (!declares(d.name, name)) continue;
        const call = d.initializer;
        return !!call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && DRAFT_HOOKS.has(call.expression.text);
      }
    }
  }
  return false;
}

/** The identifier a `value={…}` reads from: `form.text` and `answers[q]` give `form` and `answers`. */
function rootName(expr: ts.Expression): string | null {
  let e: ts.Expression = expr;
  for (;;) {
    if (ts.isIdentifier(e)) return e.text;
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isParenthesizedExpression(e)
      || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
    else if (ts.isBinaryExpression(e)) e = e.left;
    else return null;
  }
}

/** The fields of one source file that keep no draft and declare no reason. */
export function findFieldsWithoutDraft(
  file: string,
  source: string,
  holder: (name: string) => string | null = () => null,
): FieldHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: FieldHit[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const tag = node.tagName.getText(sf);
    const attrs = new Map<string, ts.JsxAttribute>();
    for (const a of node.attributes.properties) {
      if (ts.isJsxAttribute(a)) attrs.set(a.name.getText(sf), a);
    }
    if (!TEXT_TAGS.has(tag) && !attrs.has("contentEditable")) return;
    const hit = (why: string) => hits.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, why });
    const typeInit = attrs.get("type")?.initializer;
    const type = typeInit && ts.isStringLiteral(typeInit) ? typeInit.text : null;
    const valueInit = attrs.get("value")?.initializer;
    const value = valueInit && ts.isJsxExpression(valueInit) && valueInit.expression ? rootName(valueInit.expression) : null;
    const drafted = (value !== null && fromDraftHook(node, value)) || (tag === "InlineTextArea" && attrs.has("draftId"));
    if (type === "password" && drafted) return void hit("a password is bound to a draft: secrets are never stored");
    if (drafted || (type !== null && NO_SENTENCE.has(type))) return;

    const text = node.getText(sf);
    const held = /draft-held:\s*([\w./-]+)/.exec(text);
    if (held) {
      const holderSource = holder(held[1]);
      if (holderSource === null) return void hit(`draft-held names ${held[1]}, which is not a client file`);
      if (!HOLDS_A_DRAFT.test(holderSource)) return void hit(`draft-held names ${held[1]}, which holds no draft`);
      return;
    }
    const exempt = /draft-exempt:([^\n*]*)/.exec(text);
    if (exempt) {
      if (exempt[1].trim().length < MIN_REASON) hit("draft-exempt without a written reason");
      return;
    }
    hit(`<${tag}> keeps no draft: use useDraft, or declare draft-exempt: <reason> in the tag`);
  };
  visit(sf);
  return hits.sort((a, b) => a.line - b.line);
}

export function clientFiles(root = ROOT): string[] {
  return [...new Glob(`${SRC}/**/*.tsx`).scanSync({ cwd: root })]
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => !OUT_OF_SCOPE.test(f) && !/\.(test|spec)\.tsx$/.test(f))
    .sort();
}

if (import.meta.main) {
  const byName = new Map<string, string>();
  for (const f of new Glob(`${SRC}/**/*.{ts,tsx}`).scanSync({ cwd: ROOT })) {
    if (!/\.test\./.test(f)) byName.set(basename(f).replace(/\.tsx?$/, ""), join(ROOT, f));
  }
  const holder = (name: string) => {
    const path = byName.get(name.replace(/\.tsx?$/, ""));
    return path && existsSync(path) ? readFileSync(path, "utf8") : null;
  };
  const args = process.argv.slice(2);
  const files = args.length ? args.map((a) => relative(ROOT, resolve(a))) : clientFiles();
  const hits = files.flatMap((f) => findFieldsWithoutDraft(f, readFileSync(resolve(ROOT, f), "utf8"), holder));
  if (!hits.length) {
    console.log(`check:field-drafts: ok, every written field keeps a draft or says why (${files.length} files)`);
    process.exit(0);
  }
  console.error(`check:field-drafts: ${hits.length} field(s) would lose what the person wrote:`);
  for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.why}`);
  process.exit(1);
}
