/**
 * MarkdownPreview — the rendered side of a `.md` file open in `FilePane`.
 *
 * It lives in its own module for ONE reason: `rehype-raw`. That plugin is the
 * only thing in the client that pulls in `parse5`, and parse5 alone was 96% of
 * the FilePane chunk (157 KB raw / 45 KB gz) — paid on every file open, for a
 * preview that is off by default and that `panePreload` warms inside the first
 * frame's gate. Keeping the import HERE means Vite puts parse5 in this chunk,
 * which is only fetched when someone actually asks for the preview.
 *
 * The raw HTML support is not optional decoration: a README is badges, a
 * `<details>` block, an `<img align>`. Rendering it once without `rehype-raw`
 * and once with would show a frame of escaped tags and then a jump, so the
 * plugin is not lazy — the whole preview is.
 */
import { useEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { createDomFinder } from '../../lib/domFind';
import { registerFinder } from '../../state/findRegistry';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import { markdownComponents } from '../MessageContent';
import { MarkdownBaseDirContext, MarkdownImageResolverContext } from '../markdownImageContext';
import { DeepLinkAnchor } from '../ChatMarkdown';

/**
 * What a file may put on the page, whoever wrote it. A list of what stays, not of
 * what goes, so an element nobody thought of (a custom one, MathML) is out by
 * itself. Out are the elements that run code or load another document (`<iframe
 * srcdoc>` runs its script with the app's origin, and the shell has no CSP), and
 * those that act on the whole page instead of their own box (`base`, `meta`,
 * `link`, `style`, `form`).
 */
const SHOWN_ELEMENTS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'div', 'section', 'article', 'header', 'footer', 'nav', 'center', 'blockquote', 'pre', 'hr', 'br', 'wbr',
  'a', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'del', 'strike', 'ins', 'mark', 'small', 'big', 'font', 'sub', 'sup', 'code', 'kbd', 'samp', 'var', 'tt',
  'q', 'cite', 'abbr', 'dfn', 'time', 'ruby', 'rt', 'rp',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'details', 'summary', 'input', 'button', 'progress',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'img', 'picture', 'source', 'figure', 'figcaption', 'video', 'audio',
];

/**
 * A link of the file. A web address opens the way every link of the app does. A
 * place in the same file (a footnote, an anchor) is the browser's own link. A
 * relative one names another file of that repository, which the app cannot open:
 * followed, it would navigate the app's own page away, so it stays text, its
 * target in the tooltip. So does one the renderer emptied (`javascript:`, `tel:`):
 * an empty `href` reloads the app.
 */
function PreviewLink({ node: _node, href, target: _target, children, ...rest }: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  if (href && /^[a-z][a-z0-9+.-]*:/i.test(href)) return <DeepLinkAnchor href={href} title={rest.title}>{children}</DeepLinkAnchor>;
  if (href === undefined || href.startsWith('#')) return <a href={href} {...rest}>{children}</a>;
  return <span title={href || undefined} className="underline decoration-dotted">{children}</span>;
}

const PREVIEW_COMPONENTS: Components = { ...markdownComponents, a: PreviewLink };

/**
 * `resolveImage`: where a relative image is read, for a `.md` that is not the
 * copy on disk (the diff panel renders one at a revision). Absent, images
 * resolve against `baseDir` on disk as they always did.
 *
 * One rendering for every file, delivered or on the owner's disk, which holds
 * repositories written by others. Nothing in it runs, no link of it leaves the
 * app, and nothing it draws leaves its box: a `style="position:fixed"`, or the
 * app's own `fixed inset-0` classes, would lay a box over the whole window and
 * its buttons. Paint containment makes the preview the containing block, the
 * stacking context and the clip of every box in it.
 */
export default function MarkdownPreview({ content, baseDir, resolveImage, findPaneId }: {
  content: string;
  baseDir: string;
  resolveImage?: (src: string) => string | null;
  /** Register the rendered text as the find engine of pane `findPaneId`
   *  (FILE-FIND-02): no virtual list here, so the DOM is the whole text. */
  findPaneId?: string | null;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!findPaneId) return;
    const finder = createDomFinder({ root: () => rootRef.current, placeholderKey: 'find.file.placeholder' });
    const off = registerFinder(findPaneId, finder);
    return () => { off(); finder.dispose(); };
  }, [findPaneId]);
  return (
    <MarkdownBaseDirContext.Provider value={baseDir}>
      <MarkdownImageResolverContext.Provider value={resolveImage ?? null}>
        <div ref={rootRef} className="under-chrome-scroll h-full overflow-auto px-6 py-4 prose dark:prose-invert prose-sm max-w-none prose-img:inline-block prose-img:my-1 prose-p:my-2 contain-paint">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeRaw]}
            components={PREVIEW_COMPONENTS}
            allowedElements={SHOWN_ELEMENTS}
          >
            {content}
          </ReactMarkdown>
        </div>
      </MarkdownImageResolverContext.Provider>
    </MarkdownBaseDirContext.Provider>
  );
}
