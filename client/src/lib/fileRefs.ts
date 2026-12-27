/**
 * Which words of a chat message name a file (CHAT-USAB-19), and where on disk
 * that file is. Pure, so the rule is tested without a browser.
 *
 * A reference has to carry a folder (`src/app.ts`, `./a.md`, `/x/y.png`): a
 * bare `app.ts` can sit anywhere in the project, and a card saying it is gone
 * would be a lie.
 */
const EXTENSIONS = 'tsx?|jsx?|mjs|cjs|json|jsonc|md|mdx|txt|log|rs|py|go|java|kt|swift|c|h|cc|cpp|hpp|cs|rb|php|sh|zsh|bash|sql|ya?ml|toml|ini|env|lock|html?|css|scss|vue|svelte|xml|csv|tsv|pdf|png|jpe?g|gif|webp|svg|bmp|avif|ico';
const FILE_REF = new RegExp(`^(?:~/|\\.{1,2}/|/)?(?:[\\w@.+()\\[\\]-]+/)*[\\w@.+()\\[\\]-]*\\.(?:${EXTENSIONS})(?::\\d+(?::\\d+)?)?$`, 'i');
/** Addresses of the app itself: they look like paths and are not files on disk. */
const APP_ROUTE = /^\/(?:api|preview|media|uploads|task|tab|topic)\//;

/** The path on disk `text` names, or `null` when it does not name a file. */
export function resolveFileRef(text: string, root: string | null): string | null {
  if (!text.includes('/') || APP_ROUTE.test(text) || !FILE_REF.test(text)) return null;
  const path = text.replace(/(?::\d+){1,2}$/, '');
  if (path.startsWith('~/')) return path;
  if (!path.startsWith('/') && !root) return null;
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `${root}/${path}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/**
 * The folder a chat's relative paths start from, mirroring the server's choice
 * of working folder. `worktree` is `undefined` while it is being asked for.
 */
export function chatRootOf(
  projectPath: string | null | undefined,
  worktreeId: string | null | undefined,
  worktree: { absPath: string; status: string } | null | undefined,
): string | null {
  if (worktreeId && worktree === undefined) return null;
  return (worktreeId && worktree?.status === 'ready' ? worktree.absPath : projectPath) ?? null;
}

/** A sentence cut around the file references written bare in it. */
export function splitFileRefs(text: string, root: string | null): Array<string | { ref: string; path: string }> {
  if (!text.includes('/')) return [text];
  const out: Array<string | { ref: string; path: string }> = [];
  let done = 0;
  // A token is a run without spaces or quoting marks; the punctuation that closes a sentence is not part of it.
  for (const match of text.matchAll(/[^\s"'`«»<>]+/g)) {
    const lead = /^[([{]*/.exec(match[0])![0].length;
    const ref = match[0].slice(lead).replace(/[.,;:!?)\]}]+$/, '');
    const path = resolveFileRef(ref, root);
    if (!path) continue;
    const at = match.index + lead;
    out.push(text.slice(done, at), { ref, path });
    done = at + ref.length;
  }
  out.push(text.slice(done));
  return out.filter((piece) => piece !== '');
}
