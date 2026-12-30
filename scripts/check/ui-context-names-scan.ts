/**
 * scripts/check/ui-context-names-scan.ts - the names of the context sources on screen.
 *
 * The two assemblers label their blocks in the server's own words, which also
 * reach the model and the logs, so the app names them by id in
 * `contextSourceView.ts`. A block with no entry there shows the server's English
 * in the Italian app, and no other pass can see it: the text is never written in
 * the client. This one reads the ids the assemblers write and the warnings they
 * raise, and asks the client for a sentence of its own for each.
 */

export const ASSEMBLERS = ["server/context/assemble.ts", "native/server-prompt/src/context/assemble.rs"];
export const CONTEXT_VIEW = "client/src/components/Context/contextSourceView.ts";

/** A quoted block id: the prefixes of the sources the server builds itself. `file:${path}` names a file. */
const SOURCE_ID = /"((?:prompt|memory|pinned|synthetic|template|project|user):[\w.-]+)"/g;
/** The kind of a warning, as each assembler writes it. */
const WARNING_KIND = /(?:\btype:\s*|\bkind:\s*)"([\w-]+)"(?:\.into\(\))?,\s*detail:/g;
/** The route hands this block to the client under the older id (`routes/context.ts`). */
const RENAMED: Record<string, string> = { "template:project-awareness": "project:awareness" };

/** The ids the view has a name for, or declares as named by a path. */
export function namedSources(view: string): Set<string> {
  const constants = new Map([...view.matchAll(/const (\w+) = '([^']+)';/g)].map((m) => [m[1]!, m[2]!]));
  const table = view.match(/const SOURCE_KEY[^{]*\{([\s\S]*?)\n\};/)?.[1] ?? "";
  const paths = view.match(/const PATH_NAMED_SOURCES[^[]*\[\]\s*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
  const named = new Set([...`${table}\n${paths}`.matchAll(/'([^']+:[^']+)'/g)].map((m) => m[1]!));
  for (const [, constant] of table.matchAll(/\[(\w+)\]:/g)) {
    const id = constants.get(constant!);
    if (id) named.add(id);
  }
  return named;
}

export interface UnnamedContextText { file: string; what: string }

/** What an assembler writes that the view has no sentence for. */
export function unnamedContextTexts(assemblers: { file: string; source: string }[], view: string): UnnamedContextText[] {
  const named = namedSources(view);
  const out: UnnamedContextText[] = [];
  for (const { file, source } of assemblers) {
    for (const id of new Set([...source.matchAll(SOURCE_ID)].map((m) => m[1]!))) {
      if (!named.has(RENAMED[id] ?? id)) out.push({ file, what: `context source "${id}"` });
    }
    for (const kind of new Set([...source.matchAll(WARNING_KIND)].map((m) => m[1]!))) {
      if (!view.includes(`warning.type === '${kind}'`)) out.push({ file, what: `context warning "${kind}"` });
    }
  }
  return out;
}
