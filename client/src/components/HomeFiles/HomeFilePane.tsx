/**
 * One file of this computer, in a tab of its own, with the editor the projects
 * use (HOME-FILE-07). A picture, a video or a document is drawn; what nothing
 * here can read is shown where it is, in the system's file manager.
 *
 * A save says which version it starts from: a file that changed on the disk in
 * the meantime is not covered, and the person chooses.
 */
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { FolderSearch, LockKeyhole, MessageSquarePlus } from 'lucide-react';
import type { HomeAside } from '../../../../shared/home-files';
import { addCatalogue } from '../../lib/i18n';
import HOME_FILES_EN from '../../lib/i18n-home-files-en';
import HOME_FILES_IT from '../../lib/i18n-home-files-it';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { EmptyState } from '../Shared/EmptyState';
import { Spinner } from '../Shared/Spinner';
import { useToast } from '../Shared/Toast';
import { EditorSkeleton } from '../Layout/PaneSkeletons';
import { getMediaType, MediaViewer } from '../Editor/fileMedia';
import { WrapBtn } from '../Editor/ToolbarButtons';
import { FindBar } from '../Shared/FindBar';
import { useFindPaneId } from '../../state/findRegistry';
import { getFileIconDef } from '../../lib/fileIcons';
import { revealLabelKey } from '../../lib/revealInFinder';
import { lazyWarm } from '../../lib/lazyWarm';
import { loadCodeEditor } from '../../state/pane/panePreload';
import { askAboutFiles, codeOf, folderOf, homeFilesApi, homeFilesHere, nameOf, openHomeFolder, useHomeSession, type HomeText } from '../../lib/homeFiles';
import { ConsentCard, ElsewhereCard } from './HomeFilesDoors';
import { HomeTrail } from './HomeTrail';
import { UnfinishedSave } from './UnfinishedSave';

addCatalogue('it', HOME_FILES_IT);
addCatalogue('en', HOME_FILES_EN);

const CodeEditor = lazyWarm(loadCodeEditor, (m) => m.CodeEditor);

/** What was typed and not saved, by path, with the text it started from: a tab taken off the screen comes back with it. */
const unsaved = new Map<string, { typed: HomeText; disk: string }>();

export function HomeFilePane({ path }: { path: string }) {
  const session = useHomeSession();
  if (!homeFilesHere()) return <ElsewhereCard />;
  return session ? <HomeFile key={path} path={path} home={session.home} /> : <ConsentCard />;
}

type Shown = { kind: 'text'; file: HomeText } | { kind: 'media'; url: string } | { kind: 'drawn'; url: string } | { kind: 'refused'; code: string };

async function load(path: string, name: string, signal: AbortSignal): Promise<Shown> {
  const type = getMediaType(name);
  try {
    if (type === 'text') return { kind: 'text', file: unsaved.get(path)?.typed ?? await homeFilesApi.text(path, false, signal) };
    return { kind: 'media', url: URL.createObjectURL(await homeFilesApi.raw(path, signal)) };
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'not_text' && code !== 'too_large') return { kind: 'refused', code };
    const drawn = await homeFilesApi.thumbnail(path, signal).catch(() => null);
    return drawn ? { kind: 'drawn', url: URL.createObjectURL(drawn) } : { kind: 'refused', code };
  }
}

function HomeFile({ path, home }: { path: string; home: string }) {
  const tr = useT();
  const toast = useToast();
  const findPaneId = useFindPaneId();
  const name = nameOf(path);
  const [shown, setShown] = useState<Shown | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [aside, setAside] = useState<HomeAside | undefined>();
  const [wrap, setWrap] = useState(() => localStorage.getItem('editor-word-wrap') === '1');
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  const [dirty, setDirty] = useState(() => unsaved.has(path));
  const version = useRef('');
  const disk = useRef('');

  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const show = useCallback((next: Shown) => {
    if (next.kind === 'text') {
      version.current = next.file.version;
      disk.current = unsaved.get(path)?.disk ?? next.file.content;
      setAside(next.file.aside);
    }
    setShown(next);
  }, [path]);

  useEffect(() => {
    const abort = new AbortController();
    let url: string | null = null;
    void load(path, name, abort.signal).then((next) => {
      if ('url' in next) url = next.url;
      if (!abort.signal.aborted) show(next); else if (url) URL.revokeObjectURL(url);
    });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [path, name, show]);

  const reload = async (confirmed = false) => {
    try {
      const file = await homeFilesApi.text(path, confirmed);
      unsaved.delete(path);
      setDirty(false);
      setConflict(null);
      show({ kind: 'text', file });
    } catch (error) { show({ kind: 'refused', code: codeOf(error) }); }
  };

  const explain = useCallback((code: string) => {
    const key = `homeFiles.error.${code}`;
    return tr(key) === key ? tr('homeFiles.error.failed') : tr(key);
  }, [tr]);

  const save = useCallback(async (content: string, from: string = version.current) => {
    try {
      const saved = await homeFilesApi.save(path, content, from);
      version.current = saved.version;
      setAside(saved.aside);
      disk.current = content;
      unsaved.delete(path);
      setDirty(false);
      setConflict(null);
      toast.success(tr('homeFiles.saved', { name }));
    } catch (error) {
      const code = codeOf(error);
      if (code === 'changed_on_disk') setConflict(content);
      else toast.error(tr('homeFiles.notSaved', { name, reason: explain(code) }), 6_000);
    }
  }, [explain, name, path, toast, tr]);

  /** The person chose their own text: it starts from what is on the disk now. */
  const saveOver = async (content: string) => {
    try { await save(content, (await homeFilesApi.text(path, true)).version); } catch (error) { toast.error(tr('homeFiles.notSaved', { name, reason: explain(codeOf(error)) }), 6_000); }
  };

  /** What the editor holds now: typed, or as it is on the disk. */
  const typed = () => unsaved.get(path)?.typed.content ?? disk.current;
  /** Puts a text in the editor as if typed: the file changes only when the person saves. */
  const type = (content: string) => {
    const file = { path, content, version: version.current, aside };
    const same = content === disk.current;
    if (same) unsaved.delete(path); else unsaved.set(path, { typed: file, disk: disk.current });
    setDirty(!same);
    setShown({ kind: 'text', file });
  };

  const failed = (error: unknown) => {
    toast.error(explain(codeOf(error)));
  };
  const { icon: Icon, color } = getFileIconDef(name);
  const secret = shown?.kind === 'refused' && shown.code === 'secret_file';
  const errorKey = shown?.kind === 'refused' ? `homeFiles.error.${shown.code}` : '';

  return (
    <div data-testid="home-file" className="@container/home flex h-full min-h-0 flex-col bg-surface">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-app-border-light px-3 coarse:h-13">
        <HomeTrail home={home} path={folderOf(path)} onOpen={openHomeFolder} last={name} />
        {dirty && <span data-testid="home-file-unsaved" className="shrink-0 text-compact text-app-text-secondary">{tr('homeFiles.unsaved')}</span>}
        {shown?.kind === 'text' && <WrapBtn active={wrap} onClick={() => setWrap((was) => { localStorage.setItem('editor-word-wrap', was ? '0' : '1'); return !was; })} />}
        <Button variant="outline" icon={FolderSearch} className="@max-3xl/home:hidden" onClick={() => { homeFilesApi.reveal(path).catch(failed); }}>
          {tr(revealLabelKey(navigator.platform))}
        </Button>
        {!secret && <Button variant="outline" icon={MessageSquarePlus} onClick={() => { askAboutFiles([path]).catch(failed); }}><span className="@max-md/home:sr-only">{tr('homeFiles.ask')}</span></Button>}
      </header>
      {conflict !== null && (
        <div role="alert" data-testid="home-file-conflict" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-app-border-light bg-app-bg px-3 py-2 text-prose text-app-text">
          <span className="min-w-0 flex-1">{tr('homeFiles.conflict')}</span>
          <Button variant="outline" size="compact" onClick={() => { void reload(true); }}>{tr('homeFiles.conflict.theirs')}</Button>
          <Button variant="primary" size="compact" onClick={() => { void saveOver(conflict); }}>{tr('homeFiles.conflict.mine')}</Button>
        </div>
      )}
      {aside && shown?.kind === 'text' && (
        <UnfinishedSave key={aside.id} path={path} filename={name} aside={aside} now={typed} dark={dark}
          onUse={type} onGone={() => { void homeFilesApi.text(path, true).then((file) => setAside(file.aside), failed); }} onFailed={failed} />
      )}
      {findPaneId && <FindBar paneId={findPaneId} />}
      <div className="min-h-0 flex-1 overflow-hidden peer-data-[comparing=true]/unfinished:hidden">
        {shown === null ? (
          <div className="flex h-full items-center justify-center"><Spinner size="sm" /></div>
        ) : shown.kind === 'text' ? (
          <Suspense fallback={<EditorSkeleton />}>
            <CodeEditor
              content={shown.file.content}
              filename={name}
              readOnly={false}
              darkMode={dark}
              wordWrap={wrap}
              findPaneId={findPaneId}
              onChange={(content) => {
                const same = content === disk.current;
                if (same) unsaved.delete(path);
                else unsaved.set(path, { typed: { path, content, version: version.current, aside }, disk: disk.current });
                setDirty(!same);
              }}
              onSave={(content) => { void save(content); }}
            />
          </Suspense>
        ) : shown.kind === 'media' ? (
          <MediaViewer filePath={path} mediaType={getMediaType(name)} filename={name} url={shown.url} />
        ) : shown.kind === 'drawn' ? (
          <div className="flex h-full items-center justify-center bg-app-bg p-6"><img src={shown.url} alt={name} className="max-h-full max-w-full rounded-md object-contain shadow-md" /></div>
        ) : secret ? (
          <EmptyState className="h-full" icon={<LockKeyhole size={28} />} title={tr('homeFiles.secret.title')} hint={tr('homeFiles.secret.body')}
            action={<Button variant="outline" onClick={() => { void reload(true); }} testId="home-file-show-secret">{tr('homeFiles.secret.show')}</Button>} />
        ) : (
          <EmptyState className="h-full" icon={<Icon size={36} style={{ color }} />} title={tr(errorKey) === errorKey ? tr('homeFiles.error.failed') : tr(errorKey)} hint={name} />
        )}
      </div>
    </div>
  );
}
