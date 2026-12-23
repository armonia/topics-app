import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useChannelTitles } from '../../state/agentGroups';
import { apiFetch } from '../../lib/shell/net';
import { Select } from '../Shared/Select';
import { IconButton } from '../../ui/primitives/Button';
import { setProjectChannels } from '../../lib/projectFamilyApi';
import type { Project } from '../../types';

interface ChannelMessage { id: number; thread: string | null; text: string; state: 'working' | 'failed' | 'done'; created: number; sender: string | null }

/**
 * The project's chat channels: the ones chosen, each opening on the latest
 * messages it received (read-only), and a picker that adds another among the
 * chats the channel bridge already follows. Empty by default, nothing wired,
 * and no new access to the chat service: everything comes from
 * `/api/agent-channels`.
 */
export function ProjectChannelView({ project, onChanged }: { project: Project; onChanged: (p: Project) => void }) {
  const tr = useT();
  const titles = useChannelTitles();
  const chats = project.channelChats ?? [];
  const [busy, setBusy] = useState(false);
  // The first channel starts open; `null` is the person closing them all.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const open = picked === null ? null : picked && chats.includes(picked) ? picked : chats[0] ?? null;
  const free = Object.entries(titles).filter(([key]) => !key.includes(':') && !chats.includes(key));

  const save = async (next: string[], show?: string) => {
    setBusy(true);
    try { onChanged(await setProjectChannels(project.id, next)); if (show) setPicked(show); } catch { /* the list keeps the stored channels */ } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="project-channel">
      {chats.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-testid="project-channel-list">
          {chats.map((chat) => {
            const title = titles[chat] ?? tr('projectChannel.unknown');
            return (
              <li key={chat} data-testid="project-channel-row">
                <div className="flex items-center gap-1">
                  <button type="button" aria-expanded={open === chat} onClick={() => setPicked(open === chat ? null : chat)} className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 text-left text-compact text-app-text hover:bg-app-hover coarse:min-h-11">
                    {open === chat ? <ChevronDown size={13} className="flex-none" aria-hidden="true" /> : <ChevronRight size={13} className="flex-none" aria-hidden="true" />}
                    <span className="truncate">{title}</span>
                  </button>
                  <IconButton icon={X} label={tr('projectChannel.remove', { name: title })} className="coarse:h-11 coarse:w-11" onClick={busy ? false : () => { void save(chats.filter((c) => c !== chat)); }} />
                </div>
                {open === chat && <ChannelMessages chat={chat} />}
              </li>
            );
          })}
        </ul>
      )}
      <Select
        value=""
        onChange={(chat) => { void save([...chats, chat], chat); }}
        ariaLabel={tr('projectChannel.section')}
        placeholder={tr(chats.length === 0 ? 'projectChannel.none' : 'projectChannel.add')}
        disabled={busy || free.length === 0}
        testId="project-channel-select"
        options={free.map(([key, title]) => ({ value: key, label: title }))}
      />
      {chats.length > 0 && <p className="text-mini text-app-text-muted">{tr('projectChannel.readOnly')}</p>}
    </div>
  );
}

function ChannelMessages({ chat }: { chat: string }) {
  const tr = useT();
  const [messages, setMessages] = useState<ChannelMessage[] | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch(`/api/agent-channels/messages?chat=${encodeURIComponent(chat)}&limit=50`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { messages?: ChannelMessage[] } | null) => { if (alive) setMessages(body?.messages ?? []); })
      .catch(() => { if (alive) setMessages([]); });
    return () => { alive = false; };
  }, [chat]);
  if (!messages) return null;
  if (messages.length === 0) return <p className="text-mini text-app-text-muted" data-testid="project-channel-empty">{tr('projectChannel.empty')}</p>;
  return (
    <ul className="max-h-72 space-y-1 overflow-y-auto" data-testid="project-channel-messages">
      {messages.map((m) => (
        <li key={m.id} className="rounded bg-app-inset px-1.5 py-1 text-compact">
          <span className="text-mini text-app-text-muted">
            {m.sender ? `${m.sender} · ` : ''}{new Date(m.created).toLocaleString()}{m.state === 'failed' ? ` · ${tr('projectChannel.failed')}` : ''}
          </span>
          <p className="whitespace-pre-wrap break-words">{m.text}</p>
        </li>
      ))}
    </ul>
  );
}
