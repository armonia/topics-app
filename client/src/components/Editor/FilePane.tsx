import { useT } from '../../hooks/useT';
import { useState, useEffect, useLayoutEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { flushSync } from 'react-dom';
import { GitBranch } from 'lucide-react';
import { filesApi, gitApi } from '../../lib/api';
import { copyOf, openCopy, openFile, openLeft, saveFile, saveOver, throwAway, typed, type FileNotice, type FileSource, type OpenedFile } from '../../lib/fileEdits';
import { hasUnsavedText } from '../../lib/unsavedText';
import { HunkActions } from '../Git/HunkActions';
import { fetchHunks, type HunkSeed } from '../Git/hunkSeed';
import { basename } from '../../lib/path-utils';
import { FileCommands } from './FileCommands';
import { getMediaType, isHtmlFile, MediaViewer, HtmlPreview } from './fileMedia';
import { createPaneId } from '../../state/pane/adapters';
import { FindBar } from '../Shared/FindBar';
import { useFindPaneId } from '../../state/findRegistry';
import { Spinner, SpinnerFallback } from '../Shared/Spinner';
import { EditorSkeleton } from '../Layout/PaneSkeletons';
import { lazyWarm, warm } from '../../lib/lazyWarm';
import { loadCodeEditor } from '../../state/pane/panePreload';
import { CopyPathBtn, WrapBtn, PreviewBtn } from './ToolbarButtons';
import { useUnsavedText } from '../../hooks/useUnsavedText';
import { useRefMirror } from '../../hooks/useRefMirror';
import '../../lib/i18n-code-words';
import { reviewKeyOfFile } from '../../lib/suggest/store';
import { useSuggestOpen } from '../../state/suggestOpen';
import { publishPaneSheetChrome, retirePaneSheetChrome } from '../../state/paneSheetChrome';

// `lazyWarm` and not `lazy`: this pane arrives warm at boot (`panePreload`
// asks for its chunk before React renders) and then stopped HERE, on a second
// `import()` that only left once the suspense boundary was reached. The pane
// was warm; its body was not. Same chunk, same boundary if the chunk is cold -
// but when it is warm the editor renders in the same pass as the pane.
const CodeEditor = lazyWarm(loadCodeEditor, (m) => m.CodeEditor);
// `lazyWarm` for the same reason, and warmed by the diff read itself (see the
// load effect): the chunk arrives with the content, so the viewer mounts in the
// same commit as the text instead of suspending once more behind a fallback.
// Asked for only when there is something to say: most files never need it.
const UnsavedNotice = lazy(async () => {
  const { UnsavedNotice } = await import('./UnsavedNotice');
  return { default: UnsavedNotice };
});
const SuggestEditor = lazy(async () => {
  const { SuggestEditor: editor } = await import('../Suggest/SuggestEditor');
  return { default: editor };
});
const loadDiffViewer = () => import('./DiffViewer');
const DiffViewer = lazyWarm(loadDiffViewer, (m) => m.DiffViewer);
// The Markdown preview drags parse5 in through `rehype-raw` — see the header
// of MarkdownPreview.tsx. Lazy so a plain file open doesn't pay for it.
const MarkdownPreview = lazy(() => import('./MarkdownPreview'));

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * THE PREVIEW SLOT'S HANDOFF. Clicking the next file of a review does not
 * update this pane: it REPLACES the preview pane with a new one (a new id, a
 * new instance), so a "keep the previous file until the next one is read"
 * inside one instance never gets the chance. Measured: the new pane mounts, and
 * the replaced one unmounts ~2 ms later, before the next paint.
 *
 * So a pane that mounts with nothing to show registers as WAITING, and the
 * preview pane that unmounts right after hands it what it was showing (in its
 * layout cleanup, so the update is flushed before the paint). The waiting pane
 * shows it read-only, with the breadcrumb spinner, until its own file is read.
 * Only an UNMOUNTING preview hands off, and only to a pane of the same project
 * and mode that mounted within `TRANSFER_WINDOW_MS`: a diff opened next to a
 * preview that stays (a split) never shows the other pane's file.
 */
type PaneTransfer = { projectPath: string; diff: boolean; path: string; content: string; diffOriginal: string; hunks: HunkSeed | undefined };
type TransferWaiter = { projectPath: string; diff: boolean; path: string; since: number; adopt: (h: PaneTransfer) => void };
const transferWaiters = new Set<TransferWaiter>();
const TRANSFER_WINDOW_MS = 250;

interface FilePaneProps {
  filePath: string;
  projectPath: string;
  diff?: boolean;
  diffProjectPath?: string;
  onPin?: () => void;
}

export function FilePane({ filePath, projectPath, diff, diffProjectPath, onPin }: FilePaneProps) {
  const tr = useT();
  const trRef = useRefMirror(tr);
  // ⌘F: the pane's id from its host (`PaneKeepAlive`), or the file's own.
  const findPaneId = useFindPaneId() ?? createPaneId('file', filePath);
  // THE SEED: the text of this file as it was the last time it was open, read
  // synchronously so the first frame draws the editor instead of a spinner in
  // an empty pane. The fetch below leaves anyway and replaces it; what the seed
  // removes is the flash between the two (a spinner is centred, text is not, so
  // on a reload the swap was also a layout shift).
  const [content, setContent] = useState(() => copyOf(filePath) ?? '');
  // What was typed here and not saved (WINDOW-08). `opened` is the file as it was
  // read, or its copy while it is being read: `null` until then, and nothing can be typed.
  const unsaved = useUnsavedText();
  const [opened, setOpened] = useState<FileSource | null>(null);
  const openedRef = useRef<FileSource | null>(null);
  const [notice, setNotice] = useState<FileNotice | null>(null);
  const noticeRef = useRef<FileNotice | null>(null);
  const contentRef = useRef('');
  const [readTick, setReadTick] = useState(0);
  /** The file is being read. A save asked for meanwhile waits: only the reading says what it goes over. */
  const readingRef = useRef(false);
  const saveAskedRef = useRef(false);
  const showOpened = useCallback((next: OpenedFile | null) => {
    openedRef.current = next?.source ?? null;
    noticeRef.current = next?.notice ?? null;
    setOpened(openedRef.current);
    setNotice(noticeRef.current);
    if (!next) return;
    contentRef.current = next.text;
    setContent(next.text);
  }, []);
  const [diffOriginal, setDiffOriginal] = useState('');
  // Sale quando si mette in stage (o si scarta) un blocco: il diff mostrato
  // non e' piu' quello vero, e va riletto.
  const [diffTick, setDiffTick] = useState(0);
  // A pane with a cached copy in hand is not loading: it has something to draw.
  const [loading, setLoading] = useState(() => copyOf(filePath) === null);
  // THE PATH WHOSE CONTENT IS ON SCREEN, which during a switch is not yet
  // `filePath`. Switching to another file used to unmount the breadcrumb and
  // the editor for a centred spinner and mount them back 60-400 ms later, a
  // blink on every file of a review (fluidity audit panes:F9). Now the previous
  // file stays up, read-only, with a small spinner in the breadcrumb, and the
  // next one replaces it in one commit. `null` = nothing drawn yet.
  const [shownPath, setShownPath] = useState<string | null>(() => (copyOf(filePath) === null ? null : filePath));
  const shownPathRef = useRef(shownPath);
  useEffect(() => { shownPathRef.current = shownPath; }, [shownPath]);

  // The handoff (see `transferWaiters`): what this pane shows, kept current for
  // its unmount, and picked up from the pane it replaces on mount.
  const transferRef = useRef<PaneTransfer | null>(null);
  const previewRef = useRef(!!onPin);
  useEffect(() => {
    previewRef.current = !!onPin;
    if (shownPath !== null && !loading) {
      transferRef.current = { projectPath, diff: !!diff, path: shownPath, content, diffOriginal, hunks: hunkSeed };
    }
  });
  useLayoutEffect(() => {
    let waiter: TransferWaiter | null = null;
    if (shownPath === null) {
      waiter = {
        projectPath, diff: !!diff, path: filePath, since: performance.now(),
        adopt: (from) => {
          transferWaiters.delete(waiter!);
          // Our own file already landed: nothing to bridge.
          if (shownPathRef.current !== null) return;
          setContent(from.content);
          setDiffOriginal(from.diffOriginal);
          setHunkSeed(from.hunks);
          setShownPath((cur) => cur ?? from.path);
        },
      };
      transferWaiters.add(waiter);
    }
    return () => {
      if (waiter) transferWaiters.delete(waiter);
      const mine = transferRef.current;
      if (!previewRef.current || !mine) return;
      const now = performance.now();
      for (const w of transferWaiters) {
        if (w.projectPath === mine.projectPath && w.diff === mine.diff && w.path !== mine.path && now - w.since < TRANSFER_WINDOW_MS) w.adopt(mine);
      }
    };
    // Mount/unmount only: the handoff is a moment, not a subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The hunk strip of the diff, read WITH the diff (see `HunkActions.seed`).
  const [hunkSeed, setHunkSeed] = useState<HunkSeed | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [, setSaveStatus] = useState<'idle' | 'saved' | 'error'>('idle');
  const [darkMode, setDarkMode] = useState(false);

  const handleBreadcrumbOpen = useCallback((path: string, _name: string) => {
    // Tag with the OWNING project so breadcrumb navigation opens the file in
    // THIS project window, not every project in split view (see the 'open-file'
    // scoping in useProjectLayout). projectPath is always set for a file pane.
    window.dispatchEvent(new CustomEvent('open-file', {
      detail: { path, topicId: createPaneId('project', projectPath) },
    }));
  }, [projectPath]);

  const [wordWrap, setWordWrap] = useState(() => localStorage.getItem('editor-word-wrap') === '1');
  const [mdPreview, setMdPreview] = useState(false);
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });

  const filename = basename(filePath) || filePath;
  const mediaType = getMediaType(filename);
  const isMedia = mediaType !== 'text';
  const isHtml = isHtmlFile(filename);
  // Text not saved is in the source: the preview would hide it.
  const [htmlPreview, setHtmlPreview] = useState(() => !hasUnsavedText(filePath));

  const toggleWrap = useCallback(() => {
    setWordWrap(prev => {
      const next = !prev;
      localStorage.setItem('editor-word-wrap', next ? '1' : '0');
      return next;
    });
  }, []);

  const togglePreview = useCallback(() => setMdPreview(prev => !prev), []);
  // «Correct» (FILE-32): the file is not written, its suggestions go to a chat.
  const [correcting, setCorrecting] = useSuggestOpen(reviewKeyOfFile(filePath));
  const toggleHtmlPreview = useCallback(() => setHtmlPreview(prev => !prev), []);

  // Dark mode observer
  useEffect(() => {
    const check = () => setDarkMode(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const write = useCallback(async (source: FileSource, save: Promise<FileNotice | null>) => {
    try {
      const next = await save;
      if (openedRef.current !== source) return;
      noticeRef.current = next;
      setNotice(next);
      setSaveStatus('saved');
      setTimeout(() => setSaveStatus('idle'), 2000);
    } catch {
      setSaveStatus('error');
    }
  }, []);
  // Nothing is `opened` while another file is on its way: the editor still holds
  // the previous one, and a save would write it under the new path.
  const handleSave = useCallback((text: string) => {
    if (readingRef.current) { saveAskedRef.current = true; return; }
    const source = openedRef.current;
    if (source) void write(source, saveFile(unsaved, source, text));
  }, [unsaved, write]);

  // Load file content (skip for media files and HTML preview — both render via iframe)
  useEffect(() => {
    if (isMedia || (isHtml && htmlPreview)) {
      // No fetch for iframe-rendered content: converge loading→false once.
      // Deps exclude `loading`, so this cannot cascade/loop.
      setLoading(false);
      setShownPath(filePath);
      return;
    }

    let cancelled = false;
    const land = (next: OpenedFile) => {
      // Gone meanwhile: what was taken up is for whoever opens the file next.
      if (cancelled) { unsaved.letGo(filePath); return; }
      // Text typed here meanwhile is what `next` holds: it was not found again.
      const typedHere = openedRef.current?.openAs === filePath && next.notice?.kind === 'restored' && next.text === contentRef.current;
      readingRef.current = false;
      // At once: a key between this text and its drawing would go in the one it replaces.
      flushSync(() => {
        showOpened(typedHere ? { ...next, notice: noticeRef.current } : next);
        setLoading(false);
        setShownPath(filePath);
      });
      if (saveAskedRef.current) { saveAskedRef.current = false; handleSave(contentRef.current); }
    };
    const fail = (err: unknown) => {
      if (cancelled) return;
      setError(errorMessage(err) || trRef.current('editor.loadFileFailed'));
      setLoading(false);
    };
    // Only when there is nothing to show: raising the curtain over a cached
    // copy would put the spinner back exactly where the seed removed it. And
    // when the pane switches to ANOTHER file, the seed has to be re-read here:
    // the initial state only runs on mount, so without this line switching tab
    // would keep the previous file's text on screen until the fetch answers.
    // A file already open here is only read again: what is on screen may have been
    // written in, and the copy would go over it.
    readingRef.current = !diff;
    saveAskedRef.current = false;
    if (openedRef.current?.openAs !== filePath) {
      const copy = copyOf(filePath);
      if (copy === null) setLoading(true);
      else {
        if (diff) setContent(copy);
        else showOpened(openCopy(filePath, copy));
        setLoading(false);
        setShownPath(filePath);
      }
    }
    setError(null);

    // HTML source view: fetch via /preview/ (no 100KB limit, unlike /api/files/content)
    if (isHtml) {
      openFile(unsaved, filePath, true).then(land).catch(fail);
      return () => { cancelled = true; };
    }

    if (diff && diffProjectPath) {
      const gitRelPath = filePath.replace(diffProjectPath + '/', '');
      // The diff, its hunks and the viewer's chunk in ONE wait, applied in one
      // commit: the text, the hunk strip and the viewer land together, so
      // nothing below the breadcrumb moves after it (panes:F9).
      Promise.all([
        gitApi.show(diffProjectPath, gitRelPath).catch(() => ''),
        filesApi.content(filePath).catch(() => ''),
        fetchHunks(diffProjectPath, gitRelPath),
        warm(loadDiffViewer).catch(() => null),
      ]).then(([original, modified, hunks]) => {
        if (cancelled) return;
        setDiffOriginal(original);
        setContent(modified);
        setHunkSeed(hunks);
        setLoading(false);
        setShownPath(filePath);
      }).catch((err: unknown) => {
        if (cancelled) return;
        setError(errorMessage(err) || trRef.current('editor.loadDiffFailed'));
        setLoading(false);
      });
    } else {
      openFile(unsaved, filePath).then(land).catch(fail);
    }
    return () => { cancelled = true; };
  }, [filePath, diff, diffProjectPath, isMedia, isHtml, htmlPreview, diffTick, readTick, unsaved, showOpened, handleSave, trRef]);

  // Another file in this pane: the text of this one is for whoever opens it next.
  useEffect(() => () => {
    unsaved.letGo(filePath);
    showOpened(null);
  }, [filePath, unsaved, showOpened]);

  // Its text was let go of elsewhere (a tab closed, a window gone): with nothing
  // typed here, it comes here.
  useEffect(() => {
    if (!opened) return;
    const untouched = () => openedRef.current === opened && contentRef.current === opened.base;
    return unsaved.onFreed(() => {
      if (!untouched()) return;
      void openLeft(unsaved, opened, true).then((left) => {
        if (!left) return;
        if (untouched()) showOpened(left);
        else unsaved.letGo(filePath);
      });
    });
  }, [opened, filePath, unsaved, showOpened]);

  const pinnedRef = useRef(false);
  const handleChange = useCallback((newContent: string) => {
    contentRef.current = newContent;
    setContent(newContent);
    if (opened) {
      noticeRef.current = typed(unsaved, opened, newContent, noticeRef.current);
      setNotice(noticeRef.current);
    }
    if (!pinnedRef.current && onPin) {
      pinnedRef.current = true;
      onPin();
    }
  }, [onPin, opened, unsaved]);

  // What the tab's sheet acts on (TABSHEET-03): save, wrap, the project.
  const dirty = !!opened && content !== opened.base;
  const wraps = !isMedia && !(isHtml && htmlPreview);
  useEffect(() => {
    publishPaneSheetChrome(findPaneId, {
      kind: 'file', projectPath, dirty,
      save: () => handleSave(contentRef.current),
      wrap: wraps ? { on: wordWrap, toggle: toggleWrap } : undefined,
    });
  }, [findPaneId, projectPath, dirty, wraps, wordWrap, toggleWrap, handleSave]);
  useEffect(() => () => retirePaneSheetChrome(findPaneId), [findPaneId]);

  // Nothing on screen yet: the breadcrumb is already known (it is the path),
  // and the editor area waits as an editor, not as a ring in an empty pane.
  if (loading && shownPath === null) {
    return (
      <div className="under-chrome flex flex-1 flex-col min-h-0" data-testid="file-pane-loading">
        <FileCommands filePath={filePath} projectPath={projectPath} openFile={handleBreadcrumbOpen} />
        <div className="flex-1 overflow-hidden pt-(--chat-gutter)">
          <EditorSkeleton />
        </div>
      </div>
    );
  }
  // A switch in flight: the previous file is what is drawn, and it is not
  // editable meanwhile (a save now would write it under the NEW path).
  const switching = loading && shownPath !== filePath;
  const displayPath = shownPath ?? filePath;
  const displayRel = diffProjectPath ? displayPath.replace(diffProjectPath + '/', '') : displayPath;
  // What the drawn file IS (its type decides the viewer), not what is loading.
  const shownName = basename(displayPath) || displayPath;
  const shownMediaType = getMediaType(shownName);
  const shownIsMedia = shownMediaType !== 'text';
  const shownIsMd = /\.(md|mdx|markdown)$/i.test(shownName);
  const shownIsHtml = isHtmlFile(shownName);
  const shownMdBaseDir = displayPath.substring(0, displayPath.lastIndexOf('/'));

  // Prose only: source code has the editor.
  const correctable = !diff && !switching && !shownIsMedia && /\.(md|mdx|markdown|txt)$/i.test(shownName);

  // A file that did not load keeps its path bar, as in the twin EditorTabs: the
  // error alone («File too large (max 100KB)») does not say WHICH file it is,
  // and the breadcrumb is also the way to a sibling that does open. Without it
  // the bar flashed with the loading skeleton and vanished at the 413.
  if (error) {
    return (
      <div className="under-chrome flex flex-1 flex-col min-h-0">
        <FileCommands filePath={filePath} projectPath={projectPath} openFile={handleBreadcrumbOpen} />
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-prose">
          <p className="text-red-500">{error}</p>
          <button
            onClick={() => { setLoading(true); setError(null); setReadTick((n) => n + 1); }}
            className="text-primary hover:underline"
          >
            {tr('editor.retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="under-chrome flex flex-1 flex-col min-h-0" data-testid="file-pane">
      {/* Breadcrumb path bar */}
      <FileCommands filePath={displayPath} projectPath={projectPath} openFile={handleBreadcrumbOpen} actions={
        <>
          {switching && <Spinner size="xs" className="mr-1" />}
          {diff && <DiffSides />}
          {/* Correcting: the editor's own controls have nothing under them. */}
          {!(correctable && correcting) && <>
            {!shownIsMedia && !mdPreview && !(shownIsHtml && htmlPreview) && <span className="text-mini text-app-text-muted tabular-nums">{tr('editor.cursor', { line: cursorPos.line, col: cursorPos.col })}</span>}
            {!shownIsMedia && !(shownIsHtml && htmlPreview) && <WrapBtn active={wordWrap} onClick={toggleWrap} />}
            {shownIsMd && <PreviewBtn previewing={mdPreview} onClick={togglePreview} />}
            {shownIsHtml && <PreviewBtn previewing={htmlPreview} onClick={toggleHtmlPreview} label="HTML" />}
          </>}
          <CopyPathBtn filePath={displayPath} projectPath={projectPath} />
        </>
      } />

      <div className="under-chrome-strips peer flex shrink-0 flex-col has-data-[comparing=true]:min-h-0 has-data-[comparing=true]:flex-1">
      {opened && notice && (
        <Suspense fallback={null}>
          <UnsavedNotice
            notice={notice}
            text={content}
            filename={shownName}
            darkMode={darkMode}
            onSave={() => {
              if (notice.kind === 'conflict') void write(opened, saveOver(unsaved, opened, notice, contentRef.current));
              else handleSave(contentRef.current);
            }}
            onThrowAway={() => showOpened({ source: opened, text: throwAway(unsaved, opened, notice), notice: null })}
          />
        </Suspense>
      )}

      {/* ⌘F in this file (FILE-FIND-01/02): the editor, the diff or the
          Markdown preview below registers the engine; media and the HTML
          preview register none and ⌘F falls back to the project search. */}
      <FindBar paneId={findPaneId} />
      </div>
      {/* Content area */}
      <div className="relative flex-1 overflow-hidden peer-has-data-[comparing=true]:hidden">
        {correctable && !correcting && content.trim() && (
          <button
            type="button"
            data-testid="suggest-open"
            onClick={() => setCorrecting(true)}
            className="absolute bottom-3 right-4 z-10 rounded-full border border-app-border bg-app-bg px-4 py-1.5 min-h-8 coarse:min-h-11 text-prose shadow-md hover:bg-app-hover"
          >
            {tr('editor.correct')}
          </button>
        )}
        {correctable && correcting ? (
          <div className="flex h-full flex-col pt-(--chat-gutter)">
            <Suspense fallback={<EditorSkeleton />}>
              <SuggestEditor
                reviewKey={reviewKeyOfFile(filePath)}
                text={content}
                target={{ projectPath }}
                file={displayPath.replace(`${projectPath}/`, '')}
                onClose={() => setCorrecting(false)}
              />
            </Suspense>
          </div>
        ) : shownIsMedia ? (
          <div className="h-full pt-(--chat-gutter)"><MediaViewer filePath={displayPath} mediaType={shownMediaType} filename={shownName} /></div>
        ) : diff ? (
          <Suspense fallback={<EditorSkeleton />}>
            <DiffViewer
              originalContent={diffOriginal}
              modifiedContent={content}
              filename={shownName}
              darkMode={darkMode}
              findPaneId={findPaneId}
              // The blocks with their actions, here too and not only in the Git
              // pane: from the sidebar a diff opens as this tab. They scroll with it.
              lead={diffProjectPath && (
                <HunkActions
                  projectPath={diffProjectPath}
                  file={displayRel}
                  reloadKey={diffTick}
                  onApplied={() => setDiffTick(t => t + 1)}
                  seed={hunkSeed}
                />
              )}
            />
          </Suspense>
        ) : mdPreview && shownIsMd ? (
          <Suspense fallback={<SpinnerFallback />}>
            <MarkdownPreview content={content} baseDir={shownMdBaseDir} findPaneId={findPaneId} />
          </Suspense>
        ) : htmlPreview && shownIsHtml ? (
          <div className="h-full pt-(--chat-gutter)"><HtmlPreview filePath={displayPath} filename={shownName} /></div>
        ) : (
          <Suspense fallback={<EditorSkeleton />}>
            <CodeEditor
              content={content}
              filename={shownName}
              readOnly={!opened || switching}
              darkMode={darkMode}
              onSave={handleSave}
              onChange={handleChange}
              wordWrap={wordWrap}
              onCursorChange={(l, c) => setCursorPos(prev => prev.line === l && prev.col === c ? prev : { line: l, col: c })}
              findPaneId={findPaneId}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}

/** Which two versions a diff compares, beside its path. */
function DiffSides() {
  const tr = useT();
  return (
    <span data-testid="file-diff-sides" className="flex items-center gap-1.5 whitespace-nowrap text-mini text-app-text-muted">
      <GitBranch size={12} className="flex-shrink-0 text-amber-500" aria-hidden="true" />
      {tr('editor.original')} | {tr('editor.modified')}
    </span>
  );
}
