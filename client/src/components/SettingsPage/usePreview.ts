import { useEffect, useMemo, useState } from 'react';
import type { ThemeMode } from '../../types';
import type { PreviewRow, PreviewTheme, PreviewWords } from '../../ui/settings/AppPreview';
import { useT } from '../../hooks/useT';

const say = (tr: (key: string) => string, key: string) => tr(`settingsPage.preview.${key}`);

/** What the preview says. Example names, never the person's own chats: a picture is often shared. */
export function usePreviewWords(): PreviewWords {
  const tr = useT();
  return useMemo(() => ({
    automations: say(tr, 'automations'), agents: say(tr, 'agents'), board: say(tr, 'board'), message: say(tr, 'message'),
    title: say(tr, 'chat1'), ask: say(tr, 'ask'), answers: [say(tr, 'answer1'), say(tr, 'answer2')], reply: say(tr, 'reply'), done: say(tr, 'done'),
  }), [tr]);
}

/** The rows of the column as the given choices would leave them. */
export function usePreviewRows({ byState = false, archived = false }: {
  byState?: boolean;
  archived?: boolean;
} = {}): PreviewRow[] {
  const tr = useT();
  return useMemo(() => {
    const chat = (key: string, rest: Partial<PreviewRow> = {}): PreviewRow => ({ kind: 'chat', label: say(tr, key), ...rest });
    const first = [chat('chat1', { dot: 'busy', current: true }), chat('chat2', { dot: 'unread' })];
    const second = [chat('chat3', { closed: true }), chat('chat4', { dot: 'unread' })];
    // By state, who waits for you comes before who works.
    if (byState) { first.reverse(); second.reverse(); }
    return [
      { kind: 'project', label: say(tr, 'project1'), count: 4 },
      ...first,
      { kind: 'terminal', label: 'dev:client' },
      ...(archived ? [{ kind: 'archived', label: say(tr, 'old') } as const] : []),
      { kind: 'project', label: say(tr, 'project2') },
      ...second,
      { kind: 'project', label: say(tr, 'project3'), count: 1 },
    ];
  }, [tr, byState, archived]);
}

/** The theme on screen now, which is what the reading preview has to be drawn in. */
export function useThemeOnScreen(mode: ThemeMode): PreviewTheme {
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}
