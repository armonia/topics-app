import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MergeView } from '@codemirror/merge';
import { search } from '@codemirror/search';
import { codeMirrorBelowBar } from '../../lib/codeMirrorUnderBar';
import { createCodeMirrorFinder, findMarks } from '../../lib/cmFind';
import { registerFinder } from '../../state/findRegistry';
import { EditorView, lineNumbers, showPanel } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';

interface DiffViewerProps {
  originalContent: string;
  modifiedContent: string;
  filename: string;
  darkMode?: boolean;
  /** What each side is. Side by side there is room only on a wide screen: with
   *  names the two go one above the other below 768 px. */
  originalName?: string;
  modifiedName?: string;
  /** Register the two sides as the find engine of pane `findPaneId` (FILE-FIND-02). */
  findPaneId?: string | null;
  /** What stands before the text and scrolls away with it. */
  lead?: ReactNode;
}

/** How the unchanged stretches fold; the finder reopens a fold with the same numbers. */
const COLLAPSE = { margin: 3, minSize: 4 };

function getLanguageExtension(filename: string) {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'ts': case 'tsx':
      return javascript({ typescript: true, jsx: ext === 'tsx' });
    case 'js': case 'mjs': case 'cjs':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'html': case 'htm':
      return html();
    case 'css': case 'scss':
      return css();
    case 'json': case 'jsonc':
      return json();
    case 'md': case 'mdx':
      return markdown();
    case 'py':
      return python();
    default:
      return null;
  }
}

/** Inside its side, so it goes wherever that side goes. */
const named = (name?: string) => (name ? [showPanel.of(() => {
  const dom = document.createElement('div');
  dom.textContent = name;
  dom.className = 'px-3 py-1 font-sans text-mini font-medium text-app-text-secondary bg-elevated';
  return { dom, top: true };
})] : []);

const lightTheme = EditorView.theme({
  '&': {
    fontSize: '12px',
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
  },
  '.cm-gutters': {
    backgroundColor: '#fafafa',
    borderRight: '1px solid #e8e8e8',
    color: '#bbb',
  },
  '.cm-changedLine': {
    backgroundColor: '#fff8e1 !important',
  },
  '.cm-changedText': {
    backgroundColor: '#ffe082 !important',
  },
  '.cm-deletedChunk': {
    backgroundColor: '#ffebee !important',
  },
  '.cm-insertedLine': {  
    backgroundColor: '#e8f5e9 !important',
  },
});

const darkThemeStyles = EditorView.theme({
  '&': {
    fontSize: '12px',
    fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
  },
  '.cm-changedLine': {
    backgroundColor: 'rgba(255, 235, 59, 0.08) !important',
  },
  '.cm-changedText': {
    backgroundColor: 'rgba(255, 235, 59, 0.2) !important',
  },
  '.cm-deletedChunk': {
    backgroundColor: 'rgba(244, 67, 54, 0.1) !important',
  },
  '.cm-insertedLine': {
    backgroundColor: 'rgba(76, 175, 80, 0.1) !important',
  },
});

export function DiffViewer({ originalContent, modifiedContent, filename, darkMode = false, originalName, modifiedName, findPaneId, lead }: DiffViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [leadHost] = useState(() => { const el = document.createElement('div'); el.className = 'flex-none'; return el; });
  const mergeViewRef = useRef<MergeView | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    // Clean up previous
    if (mergeViewRef.current) {
      mergeViewRef.current.destroy();
      mergeViewRef.current = null;
    }

    const langExt = getLanguageExtension(filename);
    const langExtensions = langExt ? [langExt] : [];
    
    const commonExtensions = [
      lineNumbers(),
      EditorState.readOnly.of(true),
      // The search state for the find bar (no panel, no keys) and its marks.
      search(),
      codeMirrorBelowBar,
      findMarks,
      ...(darkMode
        ? [oneDark, darkThemeStyles]
        : [lightTheme, syntaxHighlighting(defaultHighlightStyle)]
      ),
      ...langExtensions,
    ];

    const mergeView = new MergeView({
      a: {
        doc: originalContent,
        extensions: [...commonExtensions, ...named(originalName)],
      },
      b: {
        doc: modifiedContent,
        extensions: [...commonExtensions, ...named(modifiedName)],
      },
      parent: containerRef.current,
      collapseUnchanged: COLLAPSE,
    });

    mergeViewRef.current = mergeView;
    mergeView.dom.classList.add('under-chrome-scroll');
    // First in what scrolls, and kept across the views this effect rebuilds.
    mergeView.dom.prepend(leadHost);

    return () => {
      mergeView.destroy();
      mergeViewRef.current = null;
    };
  }, [originalContent, modifiedContent, filename, darkMode, originalName, modifiedName, leadHost]);

  // Find over BOTH sides, left then right, counted on the documents and not
  // on the DOM (folded and off-screen lines included), FILE-FIND-02.
  useEffect(() => {
    if (!findPaneId) return;
    return registerFinder(findPaneId, createCodeMirrorFinder({
      views: () => (mergeViewRef.current ? [mergeViewRef.current.a, mergeViewRef.current.b] : []),
      collapse: COLLAPSE,
    }));
  }, [findPaneId]);

  return (
    <>
    {lead && createPortal(lead, leadHost)}
    <div
      ref={containerRef}
      data-testid="diff-viewer"
      className={`h-full w-full overflow-hidden [&_.cm-mergeView]:h-full [&_.cm-editor]:outline-none [&_.cm-scroller]:overflow-auto ${
        originalName ? 'max-md:[&_.cm-mergeViewEditors]:h-auto! max-md:[&_.cm-mergeViewEditors]:flex-col! max-md:[&_.cm-mergeViewEditor]:basis-auto!' : ''}`}
    />
    </>
  );
}
