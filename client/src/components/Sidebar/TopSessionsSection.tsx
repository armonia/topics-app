/**
 * "WHO IS SPENDING": the five heaviest Claude sessions of the last 24 hours, on
 * the Dashboard's usage section (card 8cb978eb). Read once when the panel
 * opens from `GET /api/usage/top-sessions`. With no transcripts the section is
 * not drawn at all.
 *
 * Actions: "Open" copies the command that resumes the session in its folder;
 * "Write" sends a message into it through the server.
 */
import { useEffect, useState } from 'react';
import { Copy, MessageSquare, Terminal } from 'lucide-react';
import { useCopyWithToast } from '../Shared/ObjectMenu';
import { WithObjectMenu } from '../Shared/WithObjectMenu';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import type { TopSession, TopSessionsResult } from '../../../../shared/top-sessions';
import { useTextDraft } from '../../hooks/useTextDraft';

function openFor(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h >= 48 ? `${Math.floor(h / 24)}d` : `${h}h`;
}

const compactTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function modelName(model: string): string {
  const m = /(opus|sonnet|haiku|fable)/i.exec(model);
  return m ? m[1].toLowerCase() : model;
}

export function TopSessionsSection() {
  const tr = useT();
  const [sessions, setSessions] = useState<TopSession[]>([]);
  const [writing, setWriting] = useState<string | null>(null);
  const [text, setText, clearText] = useTextDraft(writing ? `session-send:${writing}` : null);
  const [note, setNote] = useState<string | null>(null);
  const copy = useCopyWithToast();

  useEffect(() => {
    let alive = true;
    apiFetch('/api/usage/top-sessions')
      .then((r) => (r.ok ? (r.json() as Promise<TopSessionsResult>) : null))
      .then((d) => { if (alive && d) setSessions(d.sessions); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  if (sessions.length === 0) return null;

  const open = (s: TopSession) => {
    void navigator.clipboard?.writeText(`claude --resume ${s.id}`).then(() => setNote(tr('topSessions.copied')), () => {});
  };
  const send = async (s: TopSession) => {
    const res = await apiFetch('/api/usage/top-sessions/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: s.id, text }) });
    setNote(res.ok ? tr('topSessions.sent') : tr('topSessions.sendFailed'));
    if (res.ok) { clearText(text); setWriting(null); }
  };

  return (
    <div data-testid="top-sessions" className="mb-2 border-b border-app-border pb-2">
      <div className="px-1 pb-1 text-mini font-medium text-app-text">{tr('topSessions.title')}</div>
      {sessions.map((s) => (
        // A session is an object: right-click offers the row's own verbs (open, write) plus its id.
        <WithObjectMenu
          key={s.id}
          label={s.title || s.id.slice(0, 8)}
          testId="top-session-menu"
          items={[
            { id: 'open', label: tr('topSessions.openAction'), icon: Terminal, run: () => open(s) },
            { id: 'write', label: tr('topSessions.writeAction'), icon: MessageSquare, run: () => setWriting(writing === s.id ? null : s.id) },
            { id: 'copy-id', label: tr('objectMenu.copyId'), icon: Copy, run: () => copy(s.id), separated: true },
          ]}
        >
        {(menuTarget) => (
        <div data-testid="top-session-row" className="px-1 py-1" {...menuTarget}>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-app-text" title={s.cwd ?? undefined}>{s.title || s.id.slice(0, 8)}</span>
            {s.dominatesProject && <span data-testid="top-session-badge" className="flex-shrink-0 rounded bg-primary/15 px-1 text-mini text-primary">{tr('topSessions.dominates')}</span>}
            <span className="w-10 flex-shrink-0 text-right tabular-nums text-app-text-secondary">{Math.round(s.weekShare * 100)}%</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-mini text-app-text-faint">
            <span>{tr(`topSessions.origin.${s.origin}`)}</span>
            <span>{modelName(s.model)}</span>
            <span>{tr('topSessions.context', { tokens: compactTokens(s.avgContext) })}</span>
            <span>{tr('topSessions.open', { time: openFor(s.openMs) })}</span>
            <span className="ml-auto flex gap-1">
              <span data-testid="top-session-open" className="inline-flex"><Button size="sm" variant="ghost" onClick={() => open(s)}>{tr('topSessions.openAction')}</Button></span>
              <span data-testid="top-session-write" className="inline-flex"><Button size="sm" variant="ghost" onClick={() => setWriting(writing === s.id ? null : s.id)}>{tr('topSessions.writeAction')}</Button></span>
            </span>
          </div>
          {writing === s.id && (
            <div className="mt-1 flex items-center gap-1">
              <span data-testid="top-session-input" className="min-w-0 flex-1"><TextField size="sm" value={text} onChange={setText} onEnter={() => { if (text.trim()) void send(s); }} /></span>
              <Button size="sm" variant="primary" onClick={text.trim() ? () => { void send(s); } : false}>{tr('topSessions.send')}</Button>
            </div>
          )}
        </div>
        )}
        </WithObjectMenu>
      ))}
      {note && <div className="px-1 pt-1 text-mini text-app-text-faint">{note}</div>}
    </div>
  );
}
