/**
 * One file of this computer, in a tab of its own, with the editor the projects
 * use (HOME-FILE-07). A picture, a video or a document is drawn; what nothing
 * here can read is shown where it is, in the system's file manager.
 *
 * A save says which version it starts from: a file that changed on the disk in
 * the meantime is not covered, and the person chooses. What is typed is kept where
 * every editor keeps it (`lib/fileEdits`, WINDOW-08).
 */
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { FolderSearch, LockKeyhole, MessageSquarePlus } from 'lucide-react';
import type { HomeAside } from '../../../../shared/home-files';
import { addCatalogue } from '../../lib/i18n';
import HOME_FILES_EN from '../../lib/i18n-home-files-en';
import HOME_FILES_IT from '../../lib/i18n-home-files-it';
import { useT } from '../../hooks/useT';
import { useUnsavedText } from '../../hooks/useUnsavedText';
import { fileChanged, openLeft, saveFile, saveOver, throwAway, typed, type FileNotice, type FileSource } from '../../lib/fileEdits';
import { Button } from '../../ui/primitives/Button';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { EmptyState } from '../Shared/EmptyState';
import { Spinner } from '../Shared/Spinner';
import { useToast } from '../Shared/Toast';
import { EditorSkeleton } from '../Layout/PaneSkeletons';
import { getMediaType, MediaViewer } from '../Editor/fileMedia';
import { WrapBtn } from '../Editor/ToolbarButtons';
import { UnsavedNotice } from '../Editor/UnsavedNotice';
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

/** The file as `lib/fileEdits` wants it. The server tells one text from another by its version, kept here beside the text it stands for. */
function sourceOf(file: HomeText, onSaved: (aside?: HomeAside) => void): FileSource {
  let disk: Pick<HomeText, 'content' | 'version'> = file;
  const write = async (text: string, expected?: string) => {
    if (expected === undefined) {
      // Gone from the disk, and the person wants it back.
      await homeFilesApi.create(file.path, 'file');
      disk = await homeFilesApi.text(file.path, true);
    } else if (expected !== disk.content) throw fileChanged(disk.content);
    const put = async () => {
      const saved = await homeFilesApi.save(file.path, text, disk.version);
      disk = { content: text, version: saved.version };
      onSaved(saved.aside);
    };
    const from = disk.content;
    try {
      await put().catch(async (error: unknown) => {
        if (codeOf(error) !== 'changed_on_disk') throw error;
        disk = await homeFilesApi.text(file.path, true);
        // Written again with the same text: nothing would be covered.
        if (disk.content !== from) throw fileChanged(disk.content);
        await put();
      });
    } catch (error) {
      throw codeOf(error) === 'not_found' ? fileChanged(null) : error;
    }
  };
  return { file: file.path, openAs: file.path, base: file.content, write, saving: Promise.resolve() };
}

export function HomeFilePane({ path }: { path: string }) {
  const session = useHomeSession();
  if (!homeFilesHere()) return <ElsewhereCard />;
  return session ? <HomeFile key={path} path={path} home={session.home} /> : <ConsentCard />;
}

type Loaded = { kind: 'text'; file: HomeText; secret?: boolean } | Drawn;
type Shown = { kind: 'text'; content: string } | Drawn;
type Drawn = { kind: 'media'; url: string } | { kind: 'drawn'; url: string } | { kind: 'refused'; code: string };

async function load(path: string, name: string, signal: AbortSignal): Promise<Loaded> {
  const type = getMediaType(name);
  try {
    if (type === 'text') return { kind: 'text', file: await homeFilesApi.text(path, false, signal) };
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
  const unsaved = useUnsavedText();
  const source = useRef<FileSource | null>(null);
  const text = useRef('');
  const [notice, setNotice] = useState<FileNotice | null>(null);
  const [aside, setAside] = useState<HomeAside | undefined>();
  const [wrap, setWrap] = useState(() => localStorage.getItem('editor-word-wrap') === '1');
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  /** Puts a text on the screen, and says whether the file holds it. */
  const put = useCallback((content: string) => {
    text.current = content;
    setDirty(content !== source.current?.base);
    setShown({ kind: 'text', content });
  }, []);

  const show = useCallback(async (next: Loaded, gone: () => boolean) => {
    if (next.kind !== 'text') { if (!gone()) setShown(next); return; }
    const read = { ...sourceOf(next.file, setAside), secret: next.secret };
    const left = await openLeft(unsaved, read);
    if (gone()) { unsaved.letGo(read.openAs); return; }
    source.current = left?.source ?? read;
    setNotice(left?.notice ?? null);
    setAside(next.file.aside);
    put(left?.text ?? next.file.content);
  }, [put, unsaved]);

  useEffect(() => {
    const abort = new AbortController();
    let url: string | null = null;
    void load(path, name, abort.signal).then((next) => {
      if ('url' in next) url = next.url;
      if (!abort.signal.aborted) void show(next, () => abort.signal.aborted); else if (url) URL.revokeObjectURL(url);
    });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [path, name, show]);

  /** The person asked for the text of a file that may hold keys. */
  const reveal = async () => {
    try { await show({ kind: 'text', file: await homeFilesApi.text(path, true), secret: true }, () => false); } catch (error) { setShown({ kind: 'refused', code: codeOf(error) }); }
  };

  const explain = useCallback((code: string) => {
    const key = `homeFiles.error.${code}`;
    return tr(key) === key ? tr('homeFiles.error.failed') : tr(key);
  }, [tr]);

  /** `over`: the person saw that the file changed, and chose their own text. */
  const save = async (content: string, over?: FileNotice) => {
    const from = source.current;
    if (!from) return;
    try {
      const next = await (over ? saveOver(unsaved, from, over, content) : saveFile(unsaved, from, content));
      setNotice(next);
      setDirty(text.current !== from.base);
      if (!next) toast.success(tr('homeFiles.saved', { name }));
    } catch (error) {
      toast.error(tr('homeFiles.notSaved', { name, reason: explain(codeOf(error)) }), 6_000);
    }
  };

  /** Puts a text in the editor as if typed: the file changes only when the person saves. */
  const type = (content: string) => {
    if (source.current) setNotice(typed(unsaved, source.current, content, notice));
    put(content);
  };

  const failed = (error: unknown) => {
    toast.error(explain(codeOf(error)));
  };
  const { icon: Icon, color } = getFileIconDef(name);
  const secret = shown?.kind === 'refused' && shown.code === 'secret_file';
  const errorKey = shown?.kind === 'refused' ? `homeFiles.error.${shown.code}` : '';

  // The file's name is the title: here where it is, and what can be done with it.
  const trail = <HomeTrail home={home} path={folderOf(path)} onOpen={openHomeFolder} />;
  // A state, not a command: it stays on the bar where the commands have gone behind their button.
  const unsavedMark = dirty && <span data-testid="home-file-unsaved" className="shrink-0 whitespace-nowrap text-compact text-app-text-secondary">{tr('homeFiles.unsaved')}</span>;
  const commands = (words: boolean) => <>
    {shown?.kind === 'text' && <WrapBtn active={wrap} onClick={() => setWrap((was) => { localStorage.setItem('editor-word-wrap', was ? '0' : '1'); return !was; })} />}
    <Button variant="outline" icon={FolderSearch} title={tr(revealLabelKey(navigator.platform))} onClick={() => { homeFilesApi.reveal(path).catch(failed); }}>
      <span className={words ? '' : 'sr-only'}>{tr(revealLabelKey(navigator.platform))}</span>
    </Button>
    {!secret && <Button variant="outline" icon={MessageSquarePlus} title={tr('homeFiles.ask')} onClick={() => { askAboutFiles([path]).catch(failed); }}><span className={words ? '' : 'sr-only'}>{tr('homeFiles.ask')}</span></Button>}
  </>;

  return (
    <div data-testid="home-file" className="under-chrome @container/home flex min-h-0 flex-1 flex-col bg-surface">
      <PaneCommands tiers={[620, 980]}>
        {(tier) => <>{unsavedMark}{tier === 0 ? (
          <CommandsMenu testId="home-file-commands">
            <div className="@container/home flex flex-col gap-3 px-3 pb-3 pt-1">
              {trail}
              <div className="flex flex-wrap items-center gap-2">{commands(true)}</div>
            </div>
          </CommandsMenu>
        ) : (
          <>
            <div className="@container/home flex w-[26cqw] justify-end">{trail}</div>
            {commands(tier > 1)}
          </>
        )}</>}
      </PaneCommands>
      <div className="under-chrome-strips peer flex shrink-0 flex-col has-data-[comparing=true]:min-h-0 has-data-[comparing=true]:flex-1">
      {notice && shown?.kind === 'text' && (
        <UnsavedNotice notice={notice} text={shown.content} filename={name} darkMode={dark}
          onSave={() => { void save(text.current, notice); }}
          onThrowAway={() => { if (!source.current) return; put(throwAway(unsaved, source.current, notice)); setNotice(null); }} />
      )}
      {aside && shown?.kind === 'text' && (
        <UnfinishedSave key={aside.id} path={path} filename={name} aside={aside} dirty={dirty} dark={dark}
          onUse={type} onGone={() => { void homeFilesApi.text(path, true).then((file) => setAside(file.aside), failed); }} onFailed={failed} />
      )}
      {findPaneId && <FindBar paneId={findPaneId} />}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden peer-has-data-[comparing=true]:hidden">
        {shown === null ? (
          <div className="flex h-full items-center justify-center"><Spinner size="sm" /></div>
        ) : shown.kind === 'text' ? (
          <Suspense fallback={<EditorSkeleton />}>
            <CodeEditor
              content={shown.content}
              filename={name}
              readOnly={false}
              darkMode={dark}
              wordWrap={wrap}
              findPaneId={findPaneId}
              onChange={type}
              onSave={(content) => { void save(content); }}
            />
          </Suspense>
        ) : shown.kind === 'media' ? (
          <div className="h-full pt-(--chat-gutter)"><MediaViewer filePath={path} mediaType={getMediaType(name)} filename={name} url={shown.url} /></div>
        ) : shown.kind === 'drawn' ? (
          <div className="flex h-full items-center justify-center bg-app-bg p-6"><img src={shown.url} alt={name} className="max-h-full max-w-full rounded-md object-contain shadow-md" /></div>
        ) : secret ? (
          <EmptyState className="h-full" icon={<LockKeyhole size={28} />} title={tr('homeFiles.secret.title')} hint={tr('homeFiles.secret.body')}
            action={<Button variant="outline" onClick={() => { void reveal(); }} testId="home-file-show-secret">{tr('homeFiles.secret.show')}</Button>} />
        ) : (
          <EmptyState className="h-full" icon={<Icon size={36} style={{ color }} />} title={tr(errorKey) === errorKey ? tr('homeFiles.error.failed') : tr(errorKey)} hint={name} />
        )}
      </div>
    </div>
  );
}
