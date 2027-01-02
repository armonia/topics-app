import { useState, useEffect, useCallback, useImperativeHandle, forwardRef, lazy, Suspense } from 'react';
import { copyText } from '../../lib/clipboard';
import { X, File, Copy, Check, Pin } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { openFile as readFile, openLeft, saveFile, saveOver, throwAway, typed, type FileNotice, type FileSource } from '../../lib/fileEdits';
import { hasUnsavedText } from '../../lib/unsavedText';
import { basename } from '../../lib/path-utils';
import { useUnsavedText } from '../../hooks/useUnsavedText';
import { useRefMirror } from '../../hooks/useRefMirror';
import { getFileIconDef } from '../../lib/fileIcons';
import { markdownComponents } from '../MessageContent';
import { BreadcrumbNav } from './BreadcrumbNav';
import { getMediaType, isHtmlFile, MediaViewer, HtmlPreview } from './fileMedia';
import { Spinner, SpinnerFallback } from '../Shared/Spinner';
import { useConfirm } from '../../hooks/useConfirm';
import { useHoverReveal } from '../../hooks/useHoverReveal';
import { useT } from '../../hooks/useT';
import { lazyWarm } from '../../lib/lazyWarm';
import { loadCodeEditor } from '../../state/pane/panePreload';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { POPOVER_ITEM } from '../../lib/popoverStyles';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { useMobile } from '../../hooks/useMobile';
import { CopyPathBtn, WrapBtn, PreviewBtn } from './ToolbarButtons';
import '../../lib/i18n-code-words';

// `lazyWarm`, same reason as in `FilePane`: this module is itself warmed from
// the boot snapshot, and a bare `lazy()` here would put the spinner one hop
// further down instead of removing it.
// Asked for only when there is something to say: most files never need it.
const UnsavedNotice = lazy(async () => {
  const { UnsavedNotice } = await import('./UnsavedNotice');
  return { default: UnsavedNotice };
});
const CodeEditor = lazyWarm(loadCodeEditor, (m) => m.CodeEditor);

export interface TabInfo {
  path: string;
  name: string;
  content: string;
  originalContent: string;
  /** The file as it was read: without it nothing can be typed. */
  source?: FileSource;
  notice?: FileNotice | null;
  loading?: boolean;
  preview?: boolean;
  lineNumber?: number;
  /**
   * Il caricamento è fallito. Sta QUI e non in `content` per una ragione precisa:
   * scrivere `content: "Error: File too large"` con `originalContent: ''` produceva
   * un buffer scrivibile e già "modificato" — un ⌘S riflesso sovrascriveva il file
   * VERO con il messaggio d'errore. In questo repo bastava aprire
   * `PanelGrid.tsx` (137 KB) o `useProjectLayout.ts` (113 KB): il server risponde
   * 413 sopra i 100 KB (server/routes/files.ts:251).
   *
   * Il file gemello `FilePane.tsx` teneva già l'errore in uno stato a sé, con un
   * Retry; qui era l'unica superficie divergente.
   */
  loadError?: string;
}

interface EditorTabsProps {
  projectPath: string;
}

export const EditorTabs = forwardRef<EditorTabsHandle, EditorTabsProps>(function EditorTabs({ projectPath }, ref) {
  const tr = useT();
  const t = useT();
  const confirm = useConfirm();
  // La X di una tab non ha un altro percorso col dito (il tasto centrale e' del
  // mouse): senza puntatore si vede.
  const closeReveal = useHoverReveal('self', { touch: 'shown' });
  // The tab's own menu (CTXMENU-01): a right-click on a file tab used to fall
  // to the system menu ("Reload", "Inspect Element") over a strip whose tabs
  // have commands of their own. Same menu on a long press.
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  const { isTouch } = useMobile();
  const tabPress = useLongPress(openContextMenuAt, { enabled: isTouch });
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [darkMode, setDarkMode] = useState(false);
  const [saveStatus, setSaveStatus] = useState<Record<string, 'saved' | 'error'>>({});
  const [wordWrap, setWordWrap] = useState(() => localStorage.getItem('editor-word-wrap') === '1');
  const [mdPreviewTabs, setMdPreviewTabs] = useState<Record<string, boolean>>({});
  const [htmlPreviewTabs, setHtmlPreviewTabs] = useState<Record<string, boolean>>({});
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });
  // What was typed in any of these files and not saved (WINDOW-08).
  const unsaved = useUnsavedText(`files:${projectPath}`);
  const tabsRef = useRefMirror(tabs);
  const patchTab = useCallback((path: string, patch: Partial<TabInfo>) => {
    setTabs(prev => prev.map(t => t.path === path ? { ...t, ...patch } : t));
  }, []);
  // Each file is read on its own: opening one must not call off another.
  const load = useCallback((path: string, html = false) => {
    readFile(unsaved, path, html).then(({ source, text, notice }) => {
      if (!tabsRef.current.some(t => t.path === path)) { unsaved.letGo(path); return; }
      patchTab(path, { source, notice, content: text, originalContent: source.base, loadError: undefined, loading: false });
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      patchTab(path, { content: '', originalContent: '', source: undefined, loadError: message || 'Caricamento del file fallito', loading: false });
    });
  }, [unsaved, tabsRef, patchTab]);

  useEffect(() => {
    const check = () => setDarkMode(document.documentElement.classList.contains('dark'));
    check();
    const obs = new MutationObserver(check);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);

  const openFile = useCallback((path: string, name: string, lineNumber?: number, preview: boolean = true) => {
    // Save to recent files
    try {
      const key = `recent-files-${projectPath}`;
      const recent: { path: string; name: string; timestamp: number }[] = JSON.parse(localStorage.getItem(key) || '[]');
      const filtered = recent.filter(r => r.path !== path);
      filtered.unshift({ path, name, timestamp: Date.now() });
      localStorage.setItem(key, JSON.stringify(filtered.slice(0, 20)));
    } catch { /* recent-files list is a convenience; corrupt or full storage is skipped */ }

    // Binary/media files (pdf, image, video, audio) are rendered via /preview/ iframe;
    // we must NOT fetch their bytes through /api/files/content (which has a 100KB text limit).
    // HTML is also rendered in an iframe by default, so we can skip the fetch too.
    const mediaType = getMediaType(name);
    const skipFetch = mediaType !== 'text' || isHtmlFile(name);

    // Decided here and not inside `setTabs`: with several files opened at once
    // React runs that later, and the second one was never read.
    const shouldFetch = !skipFetch && !tabsRef.current.some(t => t.path === path);

    setTabs(prev => {
      const existing = prev.findIndex(t => t.path === path);
      if (existing >= 0) {
        setActiveIndex(existing);
        // Update lineNumber if provided
        if (lineNumber !== undefined) {
          return prev.map((t, i) => i === existing ? { ...t, lineNumber } : t);
        }
        return prev;
      }

      // If there's an existing preview tab, replace it
      const previewIndex = prev.findIndex(t => t.preview);
      const newTab: TabInfo = { path, name, content: '', originalContent: '', loading: !skipFetch, preview, lineNumber };

      if (previewIndex >= 0 && preview) {
        // Replace the existing preview tab
        const next = [...prev];
        next[previewIndex] = newTab;
        setActiveIndex(previewIndex);
        return next;
      }

      setActiveIndex(prev.length);
      return [...prev, newTab];
    });

    // Read OUTSIDE setTabs. An HTML page with text not saved opens on its source,
    // or the preview would hide it.
    if (shouldFetch) load(path);
    else if (isHtmlFile(name) && hasUnsavedText(path)) {
      setHtmlPreviewTabs(prev => ({ ...prev, [path]: false }));
      // Until it is read there is no editor: one that is empty and drops the letters is worse.
      if (!tabsRef.current.find(t => t.path === path)?.source) patchTab(path, { loading: true });
      load(path, true);
    }
  }, [projectPath, load, tabsRef, patchTab]);

  const pinTab = useCallback((path: string) => {
    setTabs(prev => prev.map(t => t.path === path ? { ...t, preview: false } : t));
  }, []);

  useImperativeHandle(ref, () => ({ openFile, pinTab }), [openFile, pinTab]);

  // The files left unsaved here by a window that is gone, or by a tab moved
  // here: all of them come back, not only the one that was on show.
  useEffect(() => {
    let gone = false;
    const bring = async () => {
      for (const { openAs } of await unsaved.leftHere()) {
        if (gone) return;
        if (!tabsRef.current.some(t => t.path === openAs)) openFile(openAs, basename(openAs) || openAs, undefined, false);
      }
    };
    void bring();
    const stop = unsaved.onFreed(() => {
      void bring();
      for (const tab of tabsRef.current) {
        const { source, path } = tab;
        if (!source || tab.content !== source.base) continue;
        void openLeft(unsaved, source, true).then((left) => {
          if (!left) return;
          const now = tabsRef.current.find(t => t.path === path);
          if (gone || now?.source !== source || now.content !== source.base) unsaved.letGo(path);
          else patchTab(path, { source: left.source, notice: left.notice, content: left.text, originalContent: left.source.base });
        });
      }
    });
    return () => { gone = true; stop(); };
  }, [unsaved, tabsRef, openFile, patchTab]);

  const closeTab = useCallback(async (index: number, e?: React.MouseEvent) => {
    e?.stopPropagation();
    // Modifiche non salvate: si chiede, come fa già `TopicSettingsModal.tsx:94` per
    // lo stesso caso. Prima la X (e il click centrale) buttavano via il lavoro senza
    // una parola — e il pallino "Unsaved changes" era lì a dire che c'era.
    const closing = tabs[index];
    if (closing && !closing.loadError && closing.content !== closing.originalContent) {
      if (!await confirm({ title: `"${closing.name}" ha modifiche non salvate.`, body: 'Chiudere senza salvare?', confirmLabel: 'Chiudi senza salvare', irreversible: true })) return;
      unsaved.settle(closing.path);
    }
    setTabs(prev => {
      const next = prev.filter((_, i) => i !== index);
      setActiveIndex(ai => {
        if (index < ai) return ai - 1;
        if (index === ai) return Math.min(ai, next.length - 1);
        return ai;
      });
      return next;
    });
  }, [tabs, confirm, unsaved]);

  const handleContentChange = useCallback((path: string, newContent: string) => {
    const tab = tabsRef.current.find(t => t.path === path);
    const notice = tab?.source ? typed(unsaved, tab.source, newContent, tab.notice ?? null) : null;
    patchTab(path, { content: newContent, preview: false, notice });
  }, [unsaved, tabsRef, patchTab]);

  const write = useCallback(async (path: string, source: FileSource, save: Promise<FileNotice | null>) => {
    try {
      const notice = await save;
      patchTab(path, { originalContent: source.base, notice });
      if (notice) return;
      setSaveStatus(prev => ({ ...prev, [path]: 'saved' }));
      setTimeout(() => setSaveStatus(prev => { const n = { ...prev }; delete n[path]; return n; }), 2000);
    } catch {
      setSaveStatus(prev => ({ ...prev, [path]: 'error' }));
    }
  }, [patchTab]);
  const handleSave = useCallback((content: string) => {
    const tab = tabs[activeIndex];
    // Difesa in profondità: il render non monta l'editor su un tab in errore, ma un
    // salvataggio non deve poter partire comunque — è il percorso che distruggeva
    // il file.
    if (!tab?.source || tab.loadError) return;
    void write(tab.path, tab.source, saveFile(unsaved, tab.source, content));
  }, [tabs, activeIndex, unsaved, write]);

  const toggleWrap = useCallback(() => {
    setWordWrap(prev => {
      const next = !prev;
      localStorage.setItem('editor-word-wrap', next ? '1' : '0');
      return next;
    });
  }, []);

  const togglePreview = useCallback(() => {
    const tab = tabs[activeIndex];
    if (!tab) return;
    setMdPreviewTabs(prev => ({ ...prev, [tab.path]: !prev[tab.path] }));
  }, [tabs, activeIndex]);

  const toggleHtmlPreview = useCallback(() => {
    const tab = tabs[activeIndex];
    if (!tab) return;
    // If user switches to source view for HTML, lazy-fetch content (first time only).
    // Use /preview/ endpoint (no 100KB limit) since HTML files can easily be larger.
    const goingToSource = htmlPreviewTabs[tab.path] !== false; // default true, so toggling goes to source
    setHtmlPreviewTabs(prev => ({ ...prev, [tab.path]: !(prev[tab.path] ?? true) }));
    if (goingToSource && !tab.source && !tab.loading) {
      patchTab(tab.path, { loading: true });
      load(tab.path, true);
    }
  }, [tabs, activeIndex, htmlPreviewTabs, load, patchTab]);

  const activeTab = tabs[activeIndex];
  const activeIsMd = activeTab ? /\.(md|mdx|markdown)$/i.test(activeTab.name) : false;
  const activeMdPreview = activeTab ? !!mdPreviewTabs[activeTab.path] : false;
  const activeMediaType = activeTab ? getMediaType(activeTab.name) : 'text';
  const activeIsMedia = activeMediaType !== 'text';
  const activeIsHtml = activeTab ? isHtmlFile(activeTab.name) : false;
  const activeHtmlPreview = activeTab ? (htmlPreviewTabs[activeTab.path] ?? true) : false;

  if (tabs.length === 0) {
    return (
      <div className="flex items-center justify-center h-full text-app-text-tertiary text-prose">
        <div className="text-center">
          <File size={32} className="mx-auto mb-2 opacity-30" />
          <p>{tr('editor.selectFile')}</p>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="editor-tabs" className="flex flex-col h-full">
      {/* Tab bar */}
      <div className="flex items-center overflow-x-auto border-b border-app-border bg-app-hover dark:bg-app-panel flex-shrink-0">
        {tabs.map((tab, i) => {
          const isActive = i === activeIndex;
          const isModified = tab.content !== tab.originalContent;
          const status = saveStatus[tab.path];
          return (
            <div
              key={tab.path}
              onClick={() => { if (tabPress.consumeClick()) return; setActiveIndex(i); }}
              onDoubleClick={() => { if (tab.preview) pinTab(tab.path); }}
              onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(i); } }}
              onContextMenu={(e) => { e.preventDefault(); setTabMenu({ x: e.clientX, y: e.clientY, path: tab.path }); }}
              {...tabPress.handlers}
              data-pressing={tabPress.pressed || undefined}
              data-editor-tab={tab.path}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-compact cursor-pointer border-r border-app-border max-w-45 group select-none ${
                isActive
                  ? 'bg-surface text-app-text border-b-2 border-b-primary'
                  : 'text-app-text-muted hover:bg-app-hover'
              }`}
            >
              <span className="flex items-center justify-center w-3.5 h-3.5 flex-shrink-0">{(() => { const d = getFileIconDef(tab.name); const I = d.icon; return <I size={12} style={{ color: d.color }} />; })()}</span>
              <span className={`truncate ${tab.preview ? 'italic' : ''}`}>{tab.name}</span>
              {isModified && <span className="w-2 h-2 rounded-full bg-primary flex-shrink-0" title={t('names.unsaved')} />}
              {status === 'saved' && <span className="flex-shrink-0"><Check className="w-3 h-3 text-green-500" aria-hidden="true" /></span>}
              {status === 'error' && <span className="text-mini text-red-500 flex-shrink-0">!</span>}
              <button
                onClick={(e) => closeTab(i, e)}
                aria-label={t('editor.tab.close', { name: tab.name })}
                className={`ml-auto p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 flex-shrink-0 ${closeReveal}`}
              >
                <X size={10} />
              </button>
            </div>
          );
        })}
      </div>
      {tabMenu && (() => {
        const index = tabs.findIndex((tb) => tb.path === tabMenu.path);
        const tab = tabs[index];
        if (!tab) return null;
        const close = () => setTabMenu(null);
        return (
          <ContextMenuPortal open x={tabMenu.x} y={tabMenu.y} onClose={close} ariaLabel={tab.name}>
            <button role="menuitem" className={POPOVER_ITEM} onClick={() => { close(); void closeTab(index); }}>
              <X size={14} className="text-app-text-tertiary" />
              {t('editor.tab.menu.close')}
            </button>
            {tab.preview && (
              <button role="menuitem" className={POPOVER_ITEM} onClick={() => { close(); pinTab(tab.path); }}>
                <Pin size={14} className="text-app-text-tertiary" />
                {t('editor.tab.menu.keepOpen')}
              </button>
            )}
            <button
              role="menuitem"
              className={POPOVER_ITEM}
              onClick={() => { close(); void copyText(tab.path.replace(projectPath, '').replace(/^\//, '')); }}
            >
              <Copy size={14} className="text-app-text-tertiary" />
              {t('editor.tab.menu.copyPath')}
            </button>
          </ContextMenuPortal>
        );
      })()}

      {/* Breadcrumb path bar */}
      {activeTab && (
        <BreadcrumbNav filePath={activeTab.path} projectPath={projectPath} openFile={openFile} actions={
          <>
            {!activeIsMedia && !activeMdPreview && !(activeIsHtml && activeHtmlPreview) && <span className="text-mini text-app-text-muted tabular-nums">{tr('editor.cursor', { line: cursorPos.line, col: cursorPos.col })}</span>}
            {!activeIsMedia && !(activeIsHtml && activeHtmlPreview) && <WrapBtn active={wordWrap} onClick={toggleWrap} />}
            {activeIsMd && <PreviewBtn previewing={activeMdPreview} onClick={togglePreview} />}
            {activeIsHtml && <PreviewBtn previewing={activeHtmlPreview} onClick={toggleHtmlPreview} label="HTML" />}
            <CopyPathBtn filePath={activeTab.path} projectPath={projectPath} />
          </>
        } />
      )}

      {activeTab?.source && activeTab.notice && (
        <Suspense fallback={null}>
          <UnsavedNotice
            key={activeTab.path}
            notice={activeTab.notice}
            text={activeTab.content}
            filename={activeTab.name}
            darkMode={darkMode}
            onSave={() => { const { path, source, notice, content } = activeTab; void write(path, source!, saveOver(unsaved, source!, notice!, content)); }}
            onThrowAway={() => { const text = throwAway(unsaved, activeTab.source!, activeTab.notice ?? null); patchTab(activeTab.path, { content: text, originalContent: text, notice: null }); }}
          />
        </Suspense>
      )}

      {/* Editor */}
      <div className="flex-1 overflow-hidden peer-data-[comparing=true]/unsaved:hidden">
        {activeTab?.loading ? (
          <div className="flex items-center justify-center h-full">
            <Spinner size="md" />
          </div>
        ) : activeTab && activeIsHtml && activeHtmlPreview ? (
          <HtmlPreview filePath={activeTab.path} filename={activeTab.name} />
        ) : activeTab && activeIsMedia ? (
          <MediaViewer filePath={activeTab.path} mediaType={activeMediaType} filename={activeTab.name} />
        ) : activeTab && activeMdPreview && activeIsMd ? (
          <div className="h-full overflow-auto px-6 py-4 prose dark:prose-invert prose-sm max-w-none">
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
              {activeTab.content}
            </ReactMarkdown>
          </div>
        ) : activeTab?.loadError ? (
          // Nessun editor su un file che non si è caricato: quello che si vedeva
          // prima era un buffer scrivibile col messaggio d'errore dentro, e un ⌘S
          // lo scriveva sul file vero. Stesso pattern del gemello FilePane.tsx:174.
          <div className="flex items-center justify-center h-full px-6">
            <div className="text-center max-w-md">
              <p className="text-prose text-red-500 mb-1">{activeTab.loadError}</p>
              <p className="text-compact text-app-text-tertiary mb-3">
                {t('editor.loadFailed')}
              </p>
              <button
                onClick={() => { patchTab(activeTab.path, { loadError: undefined, loading: true }); load(activeTab.path, activeIsHtml); }}
                className="text-compact text-primary hover:underline"
              >
                {t('common.retry')}
              </button>
            </div>
          </div>
        ) : activeTab ? (
          <Suspense fallback={<SpinnerFallback />}>
            <CodeEditor
              key={activeTab.path}
              content={activeTab.content}
              filename={activeTab.name}
              readOnly={!activeTab.source}
              darkMode={darkMode}
              onSave={handleSave}
              onChange={(c) => handleContentChange(activeTab.path, c)}
              initialLine={activeTab.lineNumber}
              wordWrap={wordWrap}
              onCursorChange={(l, c) => setCursorPos(prev => prev.line === l && prev.col === c ? prev : { line: l, col: c })}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
});

// Expose imperative open method via ref-like pattern
export type EditorTabsHandle = {
  openFile: (path: string, name: string, lineNumber?: number, preview?: boolean) => void;
  pinTab: (path: string) => void;
};
