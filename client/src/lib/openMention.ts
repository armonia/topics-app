/** A click on a mention opens the thing it names. */
import type { MentionRef } from '../../../shared/mention';
import { openTabInApp } from './tabLink';
import { openTaskInApp } from './openTaskLink';
import { setAgentsPlace } from '../components/Agents/agentsNav';

const emit = (type: string, detail: unknown) => window.dispatchEvent(new CustomEvent(type, { detail }));

export function openMention(ref: MentionRef, notify?: (message: string) => void): void {
  switch (ref.kind) {
    case 'chat':
    case 'terminal':
    case 'project':
      openTabInApp({ kind: ref.kind, key: ref.id }, { notify });
      return;
    case 'task':
      openTaskInApp({ taskId: ref.id });
      return;
    case 'file':
      if (ref.projectPath) openTabInApp({ kind: 'file', key: ref.id, projectPath: ref.projectPath }, { notify });
      else emit('open-file', { path: ref.id });
      return;
    case 'folder':
      if (ref.projectPath) openTabInApp({ kind: 'project', key: ref.projectPath }, { notify });
      // The explorer of a window just opened mounts a moment later; selecting twice changes nothing.
      for (const wait of [0, 400, 1200]) setTimeout(() => emit('reveal-in-explorer', { path: ref.id }), wait);
      return;
    case 'agent':
      setAgentsPlace({ view: 'agent', agentId: ref.id, tab: 'activity' });
      emit('topics:open-utility', { type: 'agents' });
      return;
    case 'channel':
      setAgentsPlace({ view: 'channels' });
      emit('topics:open-utility', { type: 'agents' });
  }
}
