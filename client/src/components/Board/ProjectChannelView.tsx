import { useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useChannelTitles } from '../../state/agentGroups';
import { apiFetch } from '../../lib/shell/net';
import { setProjectChannel } from '../../lib/projectFamilyApi';
import type { Project } from '../../types';

interface ChannelMessage { id: number; thread: string | null; text: string; state: 'working' | 'failed' | 'done'; created: number; sender: string | null }

/**
 * The project's chat channel: a picker among the chats the channel bridge
 * already follows (empty by default, nothing wired) and, once one is chosen,
 * the latest messages it received, read-only. No new access to the chat
 * service: everything comes from `/api/agent-channels`.
 */
export function ProjectChannelView({ project, onChanged }: { project: Project; onChanged: (p: Project) => void }) {
  const tr = useT();
  const titles = useChannelTitles();
  const chat = project.channelChat ?? '';
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<ChannelMessage[] | null>(null);
  // A channel chosen earlier stays selectable even when the bridge has no title for it any more.
  const chats = Object.entries(titles).filter(([key]) => !key.includes(':'));
  if (chat && !chats.some(([key]) => key === chat)) chats.push([chat, chat]);

  useEffect(() => {
    if (!chat) { setMessages(null); return; }
    let alive = true;
    void apiFetch(`/api/agent-channels/messages?chat=${encodeURIComponent(chat)}&limit=50`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { messages?: ChannelMessage[] } | null) => { if (alive) setMessages(body?.messages ?? []); })
      .catch(() => { if (alive) setMessages([]); });
    return () => { alive = false; };
  }, [chat]);

  const choose = async (next: string) => {
    setBusy(true);
    try { onChanged(await setProjectChannel(project.id, next || null)); } catch { /* the select keeps the stored value */ } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="project-channel">
      <select
        disabled={busy}
        value={chat}
        onChange={(e) => { void choose(e.target.value); }}
        aria-label={tr('projectChannel.section')}
        className="w-full rounded bg-black/5 dark:bg-white/5 px-1.5 py-1 text-compact text-app-text outline-none coarse:min-h-11"
        data-testid="project-channel-select"
      >
        <option value="">{tr('projectChannel.none')}</option>
        {chats.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
      </select>
      {chat && messages && messages.length === 0 && <p className="text-mini text-app-text-muted" data-testid="project-channel-empty">{tr('projectChannel.empty')}</p>}
      {chat && messages && messages.length > 0 && (
        <ul className="max-h-72 space-y-1 overflow-y-auto" data-testid="project-channel-messages">
          {messages.map((m) => (
            <li key={m.id} className="rounded bg-black/5 dark:bg-white/5 px-1.5 py-1 text-compact">
              <span className="text-mini text-app-text-muted">
                {m.sender ? `${m.sender} · ` : ''}{new Date(m.created).toLocaleString()}{m.state === 'failed' ? ` · ${tr('projectChannel.failed')}` : ''}
              </span>
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
            </li>
          ))}
        </ul>
      )}
      {chat && <p className="text-mini text-app-text-muted">{tr('projectChannel.readOnly')}</p>}
    </div>
  );
}
