import '../../lib/i18n-delete-chat-words';
import { useEffect, useRef, useState } from 'react';
import { Dialog, DialogButton } from '@/components/Shared/Dialog';
import { Checkbox } from '@/ui/primitives/Field';
import { useT } from '@/hooks/useT';
import { DeletionError, deleteForever, previewDeletion, previewDeletionFiles } from '@/lib/deleteChat';
import { chatLabel } from '../../lib/chatLabel';
import type { DeletionFile, DeletionFiles, DeletionPart, DeletionPreview } from '../../../../shared/delete-chat';

const cardKey = (c: { storeId: string; file: string }) => `${c.storeId}\n${c.file}`;
const asError = (e: unknown) => (e instanceof DeletionError ? e : new DeletionError(String(e)));

function Files({ label, files, testId }: { label: string; files: readonly DeletionFile[]; testId: string }) {
  const tr = useT();
  return (
    <div data-testid={testId}>
      <p>{label}</p>
      <ul className="max-h-28 overflow-y-auto list-disc pl-4 text-compact break-all">
        {files.map((file, i) => <li key={`${i}-${file.name}`}>{file.name} <span className="text-app-text-muted">{file.folder}{file.reason && ` · ${tr(`deleteChat.reason.${file.reason}`)}`}</span></li>)}
      </ul>
    </div>
  );
}

function Names({ label, names, testId }: { label: string; names: readonly string[]; testId: string }) {
  return (
    <div data-testid={testId}>
      <p>{label}</p>
      <ul className="max-h-28 overflow-y-auto list-disc pl-4 text-compact break-all">
        {names.map((name, i) => <li key={`${i}-${name}`}>{name}</li>)}
      </ul>
    </div>
  );
}

/** Why the chat is still there: after a half deletion, what went and what did not. */
function Failure({ error }: { error: DeletionError }) {
  const tr = useT();
  const { outcome } = error;
  const parts = (list: readonly DeletionPart[]) => list.map((p) => tr(`deleteChat.part.${p}`)).join(', ');
  return (
    <div role="alert" className="text-red-500">
      {error.code === 'person_only' && <p>{tr('deleteChat.needsSignature')}</p>}
      {error.code !== 'person_only' && error.code !== 'subagents_running' && !outcome && <p>{tr('deleteChat.error', { error: error.message })}</p>}
      {outcome && <>
        <p>{tr('deleteChat.failed')}</p>
        <p>{outcome.removed.length ? tr('deleteChat.gone', { parts: parts(outcome.removed) }) : tr('deleteChat.goneNothing')}</p>
        <p>{tr('deleteChat.notGone')}</p>
        <ul className="list-disc pl-4 break-all">
          {outcome.failures.map((f) => (
            <li key={f.part}>
              {tr(`deleteChat.part.${f.part}`)}
              {f.total !== undefined && ` (${tr('deleteChat.partly', { gone: String(f.gone ?? 0), total: String(f.total) })})`}: {f.detail}
            </li>
          ))}
        </ul>
        {outcome.remaining.length > 0 && <p>{tr('deleteChat.stillThere', { parts: parts(outcome.remaining) })}</p>}
        {outcome.archived && <p>{tr('deleteChat.nowArchived')}</p>}
      </>}
    </div>
  );
}

/** The one confirmation of «delete forever» (mounted per chat: unmounting forgets it). */
export function DeleteChatDialog({ topic, onClose }: { topic: { id: string; name: string }; onClose: () => void }) {
  const tr = useT();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [preview, setPreview] = useState<DeletionPreview | null>(null);
  const [files, setFiles] = useState<DeletionFiles | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DeletionError | null>(null);

  // Two requests: the dialog fills at once, the files (which read the whole database) follow.
  const load = async (live: () => boolean) => {
    try {
      const p = await previewDeletion(topic.id);
      if (!live()) return;
      setPreview(p);
      const found = await previewDeletionFiles(topic.id, p.token);
      if (live()) setFiles(found);
    } catch (e) {
      if (live()) setError((before) => before ?? asError(e));
    }
  };

  useEffect(() => {
    let live = true;
    void load(() => live);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` is new on every render, the survey runs once per chat
  }, [topic.id]);

  const confirm = async () => {
    if (!preview || !files) return;
    setBusy(true);
    setError(null);
    try {
      await deleteForever(topic.id, { token: preview.token, cards: preview.memoryCards.filter((c) => ticked.has(cardKey(c))).map(({ storeId, file }) => ({ storeId, file })) });
      onClose();
    } catch (e) {
      setError(asError(e));
      // The token is single use: a second try needs a fresh survey.
      setPreview(null);
      setFiles(null);
      setBusy(false);
      await load(() => true);
    }
  };

  const toggle = (key: string) => setTicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  return (
    <Dialog
      question
      width="ask"
      title={tr('deleteChat.title')}
      // Once the deletion runs there is nothing left to cancel.
      onClose={busy ? () => {} : onClose}
      initialFocusRef={cancelRef}
      testId="delete-chat-dialog"
      footer={
        <>
          <DialogButton ref={cancelRef} onClick={onClose} disabled={busy}>{tr('common.cancel')}</DialogButton>
          <DialogButton tone="danger" mainKey="mod" onClick={() => { void confirm(); }} disabled={busy || !preview || !files || preview.runningSubagents > 0}>
            {busy ? tr('deleteChat.deleting') : tr('deleteChat.confirm')}
          </DialogButton>
        </>
      }
    >
      <div className="flex flex-col gap-2 wrap-break-word">
        <p>{tr('deleteChat.goes', { name: chatLabel(topic.name, tr) })}</p>
        {!preview && !error && <p className="text-app-text-muted">{tr('deleteChat.loading')}</p>}
        {preview && <>
          <p>{tr('deleteChat.counts', { messages: String(preview.messages) })}</p>
          {!files && !error && <p className="text-app-text-muted" role="status">{tr('deleteChat.filesLoading')}</p>}
          {files && (files.files.length > 0
            ? <Files testId="delete-chat-files" label={tr('deleteChat.files', { n: String(files.files.length) })} files={files.files} />
            : <p data-testid="delete-chat-files">{tr('deleteChat.noFiles')}</p>)}
          {files && files.sharedFiles.length > 0 && <Files testId="delete-chat-shared" label={tr('deleteChat.shared', { n: String(files.sharedFiles.length) })} files={files.sharedFiles} />}
          {preview.trash && <p className="text-app-text-muted">{tr('deleteChat.trash')}</p>}
          {preview.ownTrash && <p className="text-app-text-muted" data-testid="delete-chat-own-trash">{tr('deleteChat.ownTrash')}</p>}
          {preview.openCards.length > 0 && <Names testId="delete-chat-open-cards" label={tr('deleteChat.openCards')} names={preview.openCards} />}
          {preview.childChats > 0 && <p data-testid="delete-chat-children">{tr('deleteChat.children', { n: String(preview.childChats) })}</p>}
          {preview.subagents > 0 && <p data-testid="delete-chat-subagents">{tr('deleteChat.subagents', { n: String(preview.subagents) })}</p>}
          {preview.runningSubagents > 0 && <p role="alert" className="text-red-500">{tr('deleteChat.subagentsRunning', { n: String(preview.runningSubagents) })}</p>}
          {preview.turnRunning && <p>{tr('deleteChat.running')}</p>}
          {preview.memoryCards.length > 0 && (
            <fieldset className="flex flex-col gap-1">
              <legend className="mb-1">{tr('deleteChat.cards')}</legend>
              {preview.memoryCards.map((card) => (
                <div key={cardKey(card)} className="flex flex-col py-0.5 coarse:py-2">
                  <Checkbox label={`${card.name} (${card.store})`} checked={ticked.has(cardKey(card))} disabled={busy} onChange={() => toggle(cardKey(card))} />
                  {card.description && <span className="pl-6 text-compact text-app-text-muted">{card.description}</span>}
                </div>
              ))}
            </fieldset>
          )}
          {preview.cardsWithoutOrigin > 0 && <p className="text-app-text-muted">{tr('deleteChat.noOrigin', { n: String(preview.cardsWithoutOrigin) })}</p>}
          {preview.unreachableEngines.length > 0 && <p>{tr('deleteChat.unreachable', { engines: preview.unreachableEngines.join(', ') })}</p>}
        </>}
        <p className="text-app-text-muted">{tr('deleteChat.backup')}</p>
        {error && <Failure error={error} />}
      </div>
    </Dialog>
  );
}
