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
 * declaration of the chunks that carry our own code, before the minifier runs.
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
      const names = topLevelFunctionNames(chunk.fileName, code);
      if (names.length === 0) return null;
      // Appended after the last line, so the chunk's source map stays valid.
      return { code: `${code}\n;globalThis.__topicsKeepScopes?.(${names.join(',')});\n`, map: null };
    },
  };
}

export function topLevelFunctionNames(fileName: string, code: string): string[] {
  return parseSync(fileName, code).program.body.flatMap((node) => {
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
    return declaration?.type === 'FunctionDeclaration' && declaration.id ? [declaration.id.name] : [];
  });
}
