/**
 * The files a message names in its text (CHAT-USAB-19): a bare path, a code
 * span or a markdown link gets the card of the tool rows (`FilePathPreview`).
 * Outside a chat pane everything is drawn as it was.
 */
import { useContext, type ReactNode } from 'react';
import { resolveFileRef, splitFileRefs } from '../../lib/fileRefs';
import { ChatRootContext } from './chatTopicContext';
import { FilePathPreview } from './FilePathPreview';

export function TextWithFileRefs({ text }: { text: string }) {
  const root = useContext(ChatRootContext);
  if (root === undefined) return text;
  return splitFileRefs(text, root).map((piece, i) => (typeof piece === 'string'
    ? piece
    : <FilePathPreview key={i} path={piece.path} inline>{piece.ref}</FilePathPreview>));
}

export function InlineCode({ children }: { children?: ReactNode }) {
  const root = useContext(ChatRootContext);
  const code = <code className="bg-app-hover text-app-text-secondary px-1 py-0.5 rounded text-prose font-mono">{children}</code>;
  const path = root !== undefined && typeof children === 'string' ? resolveFileRef(children, root) : null;
  return path ? <FilePathPreview path={path} inline>{code}</FilePathPreview> : code;
}

/** A markdown link to a file of the chat; any other link is drawn as the caller says (`otherwise`). */
export function FileLink({ href, otherwise, children }: { href?: string; otherwise: ReactNode; children?: ReactNode }) {
  const root = useContext(ChatRootContext);
  let written = href ?? '';
  try { written = decodeURI(written); } catch { /* a stray `%`: read as written */ }
  const path = root !== undefined ? resolveFileRef(written, root) : null;
  // The words of the link name the file already: no bare path inside them gets a second card.
  return path
    ? <ChatRootContext.Provider value={undefined}><FilePathPreview path={path} inline>{children}</FilePathPreview></ChatRootContext.Provider>
    : otherwise;
}
