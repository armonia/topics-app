import { createContext } from 'react';

/**
 * Directory of the markdown file currently being previewed. Used by
 * `MarkdownImage` to resolve relative image srcs (e.g. `./foo.png`,
 * `images/bar.png`, `../sibling/baz.png`) into absolute filesystem paths,
 * which `getMediaUrl` turns into addresses. Null inside a chat message, whose
 * markdown has no folder on disk: a relative src stays a plain `<img>`.
 */
export const MarkdownBaseDirContext = createContext<string | null>(null);

/**
 * A resolver that decides where EVERY relative image of the markdown is read,
 * ahead of `MarkdownBaseDirContext`: the diff panel renders a `.md` at a
 * revision, and there the disk holds the wrong copy of the picture. It returns
 * a URL, or `null` for a path that must stay its alternative text. Null (the
 * default) leaves the editor pane and the chat exactly as they were.
 */
export const MarkdownImageResolverContext = createContext<((src: string) => string | null) | null>(null);
