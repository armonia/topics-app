/**
 * The label of a mention: icon and name, a click opens the thing. The name is
 * the one the thing has now; the one written in the message is what stays when
 * the thing is gone, and the label says so.
 */
import { useEffect, useState } from 'react';
import { mentionHref, type MentionRef } from '../../../../shared/mention';
import { useTerminalSessions, useTopics } from '../../contexts/TopicsContext';
import { hasLoadedBoardTasks, useBoardTasks } from '../../lib/boardTasksStore';
import { familyLabelForPath } from '../../lib/boardProjectsStore';
import { apiFetch } from '../../lib/shell/net';
import { useChannelTitles } from '../../state/agentGroups';
import { MENTION_ICON } from '../../lib/mentionIcons';
import { openMention } from '../../lib/openMention';
import { useT } from '../../hooks/useT';
import { TokenPill } from './TokenPill';
import { useToast } from './Toast';

interface Now { name?: string; state?: 'archived' | 'closed' | 'gone' }

let agentNames: Promise<Map<string, string>> | null = null;

/** Agents are renamed rarely: read once per window, for however many labels name one. */
function readAgentNames(): Promise<Map<string, string>> {
  agentNames ??= apiFetch('/api/agent-config', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() as Promise<{ agents?: { id: string; name: string }[] } | null> : null))
    .then((body) => {
      if (!body?.agents) agentNames = null;
      return new Map((body?.agents ?? []).map((a) => [a.id, a.name]));
    })
    .catch(() => { agentNames = null; return new Map<string, string>(); });
  return agentNames;
}

/** A thing outside the lists, as the permalink resolver sees it. A refusal (a guest) claims nothing. */
async function readElsewhere(mention: MentionRef): Promise<Now> {
  try {
    const res = await apiFetch(`/api/tabs/resolve?ref=${encodeURIComponent(mentionHref(mention))}`, { cache: 'no-store' });
    if (!res.ok) return {};
    const found = await res.json() as { state?: string; title?: string };
    if (found.state === 'archived') return { name: found.title, state: 'archived' };
    return found.state === 'unknown' ? { state: 'gone' } : { name: found.title };
  } catch {
    return {};
  }
}

function useNow(mention: MentionRef): Now {
  const topics = useTopics();
  const tasks = useBoardTasks();
  const terminals = useTerminalSessions();
  const titles = useChannelTitles();
  const [agentName, setAgentName] = useState<string>();
  useEffect(() => {
    if (mention.kind !== 'agent') return;
    let gone = false;
    void readAgentNames().then((names) => { if (!gone) setAgentName(names.get(mention.id)); });
    return () => { gone = true; };
  }, [mention.kind, mention.id]);
  const topic = mention.kind === 'chat' ? topics[mention.id] : undefined;
  // The feed holds the root cards alone, and no archived one.
  const task = mention.kind === 'task' ? tasks.find((t) => t.id === mention.id) : undefined;
  // What the lists here do not hold, the server is asked about once: archived, or gone.
  const missing = (mention.kind === 'chat' && !topic && Object.keys(topics).length > 0) || (mention.kind === 'task' && !task && hasLoadedBoardTasks());
  const [elsewhere, setElsewhere] = useState<Now>({});
  useEffect(() => {
    if (!missing) return;
    let gone = false;
    void readElsewhere(mention).then((now) => { if (!gone) setElsewhere(now); });
    return () => { gone = true; };
  }, [missing, mention.kind, mention.id]); // eslint-disable-line react-hooks/exhaustive-deps -- a mention is its kind and id
  if (mention.kind === 'chat') return topic ? { name: topic.name, state: topic.archived ? 'archived' : undefined } : missing ? elsewhere : {};
  if (mention.kind === 'task') return task ? { name: task.text, state: task.status === 'done' ? 'closed' : undefined } : missing ? elsewhere : {};
  if (mention.kind === 'terminal') {
    const session = terminals.find((s) => s.id === mention.id);
    return session ? { name: session.name } : terminals.length ? { state: 'closed' } : {};
  }
  if (mention.kind === 'project') return { name: familyLabelForPath(mention.id) };
  if (mention.kind === 'channel') return { name: titles[mention.id] };
  return { name: agentName };
}

export function MentionChip({ mention, onRemove }: { mention: MentionRef; onRemove?: () => void }) {
  const tr = useT();
  const toast = useToast();
  const now = useNow(mention);
  // A file is called by its path's last piece, which only a rename would change.
  const name = now.name ?? mention.name;
  const label = now.state ? `${name} · ${tr(`mention.state.${now.state}`)}` : name;
  const Icon = MENTION_ICON[mention.kind];
  return (
    <TokenPill
      testId="mention-chip"
      icon={<Icon size={12} className="flex-shrink-0" aria-hidden="true" />}
      label={label}
      labelClassName="max-w-60"
      title={`${tr(`mention.kind.${mention.kind}`)}: ${label}`}
      onOpen={() => openMention(mention, (message) => toast.warning(message))}
      onRemove={onRemove}
      removeLabel={tr('mention.remove')}
      className={`mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md px-1.5 align-baseline text-compact font-medium ${
        now.state === 'gone'
          ? 'bg-app-hover text-app-text-muted'
          : 'bg-blue-100/80 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
      }`}
    />
  );
}
