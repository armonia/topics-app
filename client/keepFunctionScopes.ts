import { parseSync, type Plugin } from 'vite';

/**
 * Oxc's compressor copies a function declaration that has ONE use into its call
 * site. For a custom hook or a module-level factory that merges its scope into
 * the component's: callbacks memoized in different renders then keep each other
 * alive through V8's shared context, and every `topic:updated` left one dead
 * copy of the topics map (~1 MB) behind in a project window.
 *
 * No `compress` option turns that rewrite off, and `__NO_INLINE__` comments are
 * ignored. A second reference does: this appends one to every top-level function
 * declaration used once in the chunks that carry our own code, before the minifier
 * runs. The ones named twice already have it, and listing them only adds weight.
 * The call never happens at runtime (the global does not exist). The rest of the
 * compression stays on. Chunks made only of dependencies are left alone.
 *
 * Guarded by tests/e2e/topics-map-retention.spec.ts (LEAK-02b, LEAK-02d).
 */
export function keepFunctionScopes(): Plugin {
  return {
    name: 'topics-keep-function-scopes',
    apply: 'build',
    renderChunk(code, chunk) {
      if (chunk.moduleIds.every((id) => id.includes('node_modules') || id.startsWith('\0'))) return null;
      const names = functionsUsedOnce(chunk.fileName, code);
      if (names.length === 0) return null;
      // Appended after the last line, so the chunk's source map stays valid.
      return { code: `${code}\n;globalThis.__topicsKeepScopes?.(${names.join(',')});\n`, map: null };
    },
  };
}

type Node = { type: string; [field: string]: unknown };

/** The fields of a node that name something without using it. */
function isPlainName(parent: Node, field: string): boolean {
  if (parent.type === 'MemberExpression') return field === 'property' && !parent.computed;
  if (parent.type === 'ExportSpecifier') return field === 'exported';
  return field === 'key' && !parent.computed;
}

/** Where a name is born. */
const BIRTHS: Record<string, string> = {
  VariableDeclarator: 'id', FunctionDeclaration: 'id', FunctionExpression: 'id', ClassDeclaration: 'id', ClassExpression: 'id', CatchClause: 'param',
};

/**
 * The top-level function declarations of a chunk with fewer than two references.
 * One whose name is also born somewhere else in the chunk counts as used once:
 * its references cannot be told from the other's.
 */
export function functionsUsedOnce(fileName: string, code: string): string[] {
  const body = parseSync(fileName, code).program.body as unknown as Node[];
  const names = body.flatMap((node) => {
    const declaration = (node.type === 'ExportNamedDeclaration' ? node.declaration : node) as Node | null;
    return declaration?.type === 'FunctionDeclaration' && declaration.id ? [(declaration.id as { name: string }).name] : [];
  });
  const uses = new Map(names.map((name) => [name, 0]));
  const births = new Map(uses);
  const visit = (value: unknown, born: boolean): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item, born); return; }
    if (!value || typeof value !== 'object' || typeof (value as Node).type !== 'string') return;
    const node = value as Node;
    if (node.type === 'Identifier') {
      const name = node.name as string;
      const into = born ? births : uses;
      if (into.has(name)) into.set(name, into.get(name)! + 1);
      return;
    }
    for (const field in node) {
      if (isPlainName(node, field)) continue;
      visit(node[field], born || field === 'params' || BIRTHS[node.type] === field);
    }
  };
  visit(body, false);
  return names.filter((name) => uses.get(name)! < 2 || births.get(name)! > 1);
}
