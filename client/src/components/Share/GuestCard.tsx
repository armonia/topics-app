import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { guestMeets, type GuestLevel } from './guestLevel';
import { Bot, MessageSquarePlus, Pencil } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { STATUS_LABEL, isProjectlessId } from '../../lib/board';
import type { TaskStatus } from '../../../../shared/board';
import { projectNameFromId } from '../../../../shared/project-name';
import { canGuestStart, guestStartRequest } from './guestStart';
import { apiFetch } from '../../lib/shell/net';
import { Spinner } from '../Shared/Spinner';
import { useTextDraft } from '../../hooks/useTextDraft';
import { DraftConflict } from '../Shared/DraftConflict';

/**
 * ONE SHARED CARD, AT THE LEVEL IT WAS SHARED AT.
 *
 * Lives in its own file because it holds the half of the scale the guest side
 * did not have. The server has enforced three levels since the write scope
 * landed - `read`, `comment`, `edit` - while this screen printed "read only"
 * at everybody and offered no way to write: the only POST to a comments
 * endpoint anywhere in the client (`lib/board.ts`) goes to
 * `/boards/:projectId/tasks/:id/comments`, a path `isGuestAllowedPath` does
 * not list, so a guest granted `edit` could not reach the capability from the
 * product at all. Two sentences, one on each side of the same permission,
 * saying opposite things.
 *
 * The two writes here are exactly the two the gate opens
 * (`GUEST_WRITE_ROUTES`): `POST /api/tasks/:id/comments` and
 * `PATCH /api/tasks/:id`. Nothing else is offered, at any level - starting a
 * run, approving, publishing are not steps on this scale.
 */

export interface SharedTask {
  id: string;
  text: string;
  status: string;
  project_id: string | null;
  preview_image: string | null;
  /** What this guest may do here. Absent from an older server: `read`, the
   *  least power, which is what that server enforced anyway. */
  level?: GuestLevel;
  dispatch_state?: string | null;
  dispatch_error?: string | null;
  agentStart?: {
    capabilityId: string;
    computerName?: string | null;
    machineName?: string | null;
    model: string;
    effort: string;
    maxDurationMinutes: number;
    executable: boolean;
    blockedReason?: string | null;
    state?: 'queued' | 'starting' | 'working' | 'completed' | 'cancelled' | 'failed' | null;
    error?: string | null;
  } | null;
}

interface ThreadComment {
  id: string;
  author: string;
  content: string;
  createdAt: string;
  kind?: string;
}

export function GuestCard({ task, onChanged }: {
  task: SharedTask;
  /** The inventory is the single source for the card list: after a write the
   *  parent refetches it rather than this card patching a copy of the row. */
  onChanged: () => void;
}) {
  const tr = useT();
  const level: GuestLevel = task.level ?? 'read';
  const [thread, setThread] = useState<ThreadComment[] | null>(null);
  const [comment, setComment, clearComment] = useTextDraft(`guest:${task.id}:comment`);
  const [editing, setEditing] = useState(false);
  const [text, setText, clearText, textConflict] = useTextDraft(`guest:${task.id}:text`, task.text);
  const draft = editing ? text : null;
  const closeEditor = () => { clearText(); setEditing(false); };
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [startState, setStartState] = useState<'idle' | 'requesting' | 'queued' | 'cancelled'>('idle');
  const [startError, setStartError] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const readThread = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}`, { credentials: 'same-origin' });
      if (!r.ok) return;
      const b = await r.json() as { comments?: ThreadComment[] };
      // `status` entries are the board's own transition log, not somebody
      // talking: showing them to a guest would be showing our internals.
      setThread((b.comments ?? []).filter((c) => (c.kind ?? 'comment') === 'comment'));
    } catch { /* the list stays as it was: a failed read is not an empty thread */ }
  }, [task.id]);

  useEffect(() => { if (guestMeets(level, 'comment')) void readThread(); }, [level, readThread]);

  useEffect(() => { if (draft !== null) areaRef.current?.focus(); }, [draft]);

  // Once this card accepted a delegated run, losing the capability on a live
  // inventory refresh is revocation feedback, not a reason to leave "Queued"
  // spinning forever.
  useEffect(() => {
    if (startState === 'queued' && !task.agentStart) setStartState('cancelled');
  }, [startState, task.agentStart]);

  const send = async () => {
    const content = comment.trim();
    if (!content || busy) return;
    setBusy(true); setFailed(false);
    try {
      const r = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ content }),
      });
      if (!r.ok) { setFailed(true); return; }
      clearComment(content);
      await readThread();
      onChanged();
    } catch { setFailed(true); } finally { setBusy(false); }
  };

  const saveText = async () => {
    const text = (draft ?? '').trim();
    if (!text || busy || textConflict) return;
    if (text === task.text) { closeEditor(); return; }
    setBusy(true); setFailed(false);
    try {
      const r = await apiFetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ text }),
      });
      if (!r.ok) { setFailed(true); return; }
      closeEditor();
      onChanged();
    } catch { setFailed(true); } finally { setBusy(false); }
  };

  const start = async () => {
    if (!canGuestStart(task) || startState !== 'idle') return;
    setStartState('requesting');
    setStartError(null);
    try {
      // No body and no execution headers: the server resolves every policy
      // field from the owner's capability.
      const response = await apiFetch(...guestStartRequest(task.id));
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        setStartError(body.error || tr('guest.start.failed'));
        setStartState('idle');
        return;
      }
      setStartState('queued');
      onChanged();
    } catch {
      setStartError(tr('guest.start.failed'));
      setStartState('idle');
    }
  };

  const effectiveStartState = task.agentStart?.state ?? task.dispatch_state;
  const startFeedback = effectiveStartState === 'cancelled'
    ? null
    : task.agentStart?.error ?? task.dispatch_error ?? startError;

  return (
    <li className="rounded-lg border border-app-border px-3 py-2.5" data-testid="guest-card">
      {draft !== null ? (
        <div className="space-y-1.5">
          <DraftConflict conflict={textConflict} />
          <textarea
            ref={areaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={tr('guest.editText')}
            data-testid="guest-edit-text"
            rows={3}
            className="w-full resize-y rounded-md border border-app-border bg-app-bg px-2 py-1.5 text-prose leading-snug text-app-text outline-none focus:border-primary"
          />
          <div className="flex gap-1.5">
            <button
              disabled={busy}
              onClick={() => void saveText()}
              data-testid="guest-edit-save"
              className="rounded-md bg-primary px-2 py-1 text-mini text-white disabled:opacity-50"
            >
              {tr('common.save')}
            </button>
            <button
              disabled={busy}
              onClick={closeEditor}
              className="rounded-md border border-app-border px-2 py-1 text-mini text-app-text-secondary disabled:opacity-50"
            >
              {tr('common.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1 text-prose leading-snug text-app-text">{task.text}</div>
          {guestMeets(level, 'edit') && (
            <button
              onClick={() => setEditing(true)}
              aria-label={tr('guest.editText')}
              data-testid="guest-edit-open"
              className="flex-shrink-0 rounded p-1 text-app-text-tertiary hover:bg-app-hover hover:text-app-text"
            >
              <Pencil size={12} />
            </button>
          )}
        </div>
      )}

      <div className="mt-1 flex items-center gap-2 text-mini text-app-text-muted">
        {/* The guest is the one person here who is NOT a Topics user:
            `in_progress` and a project slug are our internals, and this is the
            only screen where they were printed raw. Same two helpers the board
            card uses. */}
        <span>{STATUS_LABEL[task.status as TaskStatus] ?? task.status}</span>
        {task.project_id && !isProjectlessId(task.project_id) && projectNameFromId(task.project_id) && <span>· {projectNameFromId(task.project_id)}</span>}
        {/* WHAT YOU MAY DO, on the card it applies to. A single line at the
            bottom of the page cannot say it: two cards can be shared at two
            different levels, and the page-wide sentence was wrong for at
            least one of them. */}
        <span data-testid="guest-level" className="ml-auto">{tr(`guest.level.${level}`)}</span>
      </div>

      {(canGuestStart(task) || startState !== 'idle' || effectiveStartState || startFeedback) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-app-border pt-2" data-testid="guest-start-area">
          {canGuestStart(task) && !effectiveStartState && startState === 'idle' && (
            <button
              type="button"
              onClick={() => void start()}
              data-testid="guest-start"
              className="inline-flex min-h-7 items-center gap-1.5 rounded-md bg-violet-600 px-2.5 py-1 text-mini font-medium text-white outline-none focus-visible:ring-2 focus-visible:ring-violet-400 focus-visible:ring-offset-2 focus-visible:ring-offset-app-bg"
            >
              <Bot size={12} /> {tr('guest.start.action')}
            </button>
          )}
          {(startState === 'requesting' || (!effectiveStartState && startState === 'queued') || effectiveStartState === 'queued' || effectiveStartState === 'starting' || effectiveStartState === 'working') && (
            <p role="status" className="inline-flex items-center gap-1.5 text-mini text-app-text-secondary">
              <Spinner size="sm" tone="current" decorative activity={effectiveStartState === 'working' ? 'tool' : 'sync'} />
              {effectiveStartState === 'working' ? tr('guest.start.working') : tr('guest.start.queued')}
            </p>
          )}
          {(effectiveStartState === 'completed' || effectiveStartState === 'cancelled' || startState === 'cancelled') && (
            <p role="status" className="text-mini text-app-text-secondary">
              {effectiveStartState === 'completed' ? tr('guest.start.completed') : tr('guest.start.cancelled')}
            </p>
          )}
          {(effectiveStartState === 'failed' || startFeedback) && (
            <p role="alert" className="text-mini text-red-500">{startFeedback || tr('guest.start.failed')}</p>
          )}
          {task.agentStart && (
            <span className="ml-auto text-mini text-app-text-muted">
              {tr('guest.start.policy', { computer: task.agentStart.computerName ?? task.agentStart.machineName ?? tr('guest.start.authorizedComputer') })}
            </span>
          )}
        </div>
      )}

      {task.preview_image && (
        // The preview clears the gate only when it belongs to a granted task:
        // the path is open, the content is not.
        <img
          src={`/media${task.preview_image.replace(/^.*\/\.topics\/media/, '')}`}
          alt=""
          className="mt-2 max-h-64 w-full rounded-md object-contain"
          loading="lazy"
        />
      )}

      {guestMeets(level, 'comment') && (
        <div className="mt-2 border-t border-app-border pt-2">
          {thread && thread.length > 0 && (
            <ul className="mb-2 space-y-1.5" data-testid="guest-thread">
              {thread.map((c) => (
                <li key={c.id} className="text-compact leading-snug text-app-text-secondary">
                  <span className="text-app-text-muted">{c.author}</span> {c.content}
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-end gap-1.5">
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={tr('guest.commentPlaceholder')}
              aria-label={tr('guest.commentPlaceholder')}
              data-testid="guest-comment-input"
              rows={2}
              className="min-w-0 flex-1 resize-y rounded-md border border-app-border bg-app-bg px-2 py-1.5 text-compact text-app-text outline-none focus:border-primary"
            />
            <button
              disabled={busy || comment.trim().length === 0}
              onClick={() => void send()}
              aria-label={tr('guest.sendComment')}
              data-testid="guest-comment-send"
              className="flex-shrink-0 rounded-md border border-app-border p-1.5 text-app-text-tertiary hover:bg-app-hover hover:text-app-text disabled:opacity-40"
            >
              <MessageSquarePlus size={13} />
            </button>
          </div>
        </div>
      )}

      {failed && <p className="mt-1.5 text-mini text-red-500">{tr('guest.writeFailed')}</p>}
    </li>
  );
}
