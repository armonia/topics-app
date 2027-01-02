/**
 * The `@` menu of the composer: chats, cards, projects, files and folders,
 * agents and channels in one list, drawn with the rows of the ⌘K field.
 * Mounted only while a mention is being written, so nothing is read before.
 *
 * Everything it offers comes from what this window already holds or may ask
 * for: someone who cannot open a thing is never sent it, so never sees it here.
 */
import { useImperativeHandle, useMemo, useState, type Ref, type RefObject } from 'react';
import { AtSign } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useTerminalSessions, useTopics } from '../../contexts/TopicsContext';
import { useArchive } from '../../state/topicNeeds';
import { useBoardTasks } from '../../lib/boardTasksStore';
import { boardIdForPath, isProjectlessId } from '../../lib/board';
import { familyLabelForId, familyLabelForPath } from '../../lib/boardProjectsStore';
import { useNewTabProjects, useProjectFiles, useProjectFilesCut } from '../../hooks/useNewTabIndex';
import { useProjectRoots } from '../../state/projectRoots';
import { resolveProjectRoot } from '../../lib/projectRoot';
import { useAgentRegistry } from '../../state/agentRegistry';
import { useChannelTitles } from '../../state/agentGroups';
import { searchMentions, type MentionCandidate } from '../../lib/mentionSearch';
import { MENTION_ICON } from '../../lib/mentionIcons';
import type { MentionRef } from '../../../../shared/mention';
import { timeAgo } from '../../lib/timeAgo';
import { isComposingKey } from '../../lib/isComposingKey';
import { SuggestionMenu } from '../Shared/SuggestionMenu';
import { NewTabOption } from '../Browser/NewTabRows';

export interface MentionMenuHandle {
  /** True when the key was the menu's: the composer does nothing with it. */
  onKey: (e: React.KeyboardEvent) => boolean;
}

interface MentionMenuProps {
  query: string;
  /** The chat being written in: never offered to itself. */
  topicId: string;
  projectPath: string | undefined;
  onSelect: (mention: MentionRef) => void;
  onClose: () => void;
  inputRef: RefObject<HTMLElement | null>;
  ref?: Ref<MentionMenuHandle>;
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function useMentionCandidates(topicId: string, projectPath: string | undefined): MentionCandidate[] {
  const tr = useT();
  const topics = useTopics();
  const tasks = useBoardTasks();
  const terminals = useTerminalSessions();
  const projects = useNewTabProjects(projectPath);
  const files = useProjectFiles(projectPath);
  const roots = useProjectRoots();
  const { reg } = useAgentRegistry();
  const titles = useChannelTitles();

  const own = projectPath ? resolveProjectRoot(projectPath, roots) : undefined;
  const things = useMemo(() => {
    const board = own ? boardIdForPath(own) : undefined;
    const chats = Object.values(topics)
      .filter((t) => !t.subagentOf && t.id !== topicId)
      .map((t): MentionCandidate => {
        const root = t.projectPath ? resolveProjectRoot(t.projectPath, roots) : undefined;
        const at = Date.parse(t.updatedAt) || 0;
        return {
          kind: 'chat', id: t.id, name: t.name, at, near: !!own && root === own,
          detail: [tr(t.archived ? 'mention.state.archived' : 'mention.kind.chat'), root && familyLabelForPath(root), at ? timeAgo(at) : ''].filter(Boolean).join(' · '),
        };
      });
    const shells = terminals.map((s): MentionCandidate => {
      const root = resolveProjectRoot(s.cwd, roots);
      return {
        kind: 'terminal', id: s.id, name: s.name, at: Date.parse(s.createdAt) || 0, near: !!own && root === own,
        detail: [tr('mention.kind.terminal'), familyLabelForPath(root)].join(' · '),
      };
    });
    const cards = tasks.map((t): MentionCandidate => ({
      kind: 'task', id: t.id, name: t.text, at: Date.parse(t.updatedAt) || 0, near: t.projectId === board,
      detail: [tr('mention.kind.task'), isProjectlessId(t.projectId) ? tr('board.filter.noProject') : familyLabelForId(t.projectId)].join(' · '),
    }));
    const places = projects.map((p): MentionCandidate => ({
      kind: 'project', id: p.path, name: p.name, at: 0, near: p.path === own, detail: tr('mention.kind.project'),
    }));
    return [...chats, ...shells, ...cards, ...places];
  }, [topics, terminals, tasks, projects, roots, own, topicId, tr]);

  const tree = useMemo(() => {
    if (!projectPath) return [];
    const folders = new Set<string>();
    for (const file of files) {
      for (let cut = file.lastIndexOf('/'); cut > 0; cut = file.lastIndexOf('/', cut - 1)) folders.add(file.slice(0, cut));
    }
    const entry = (kind: 'file' | 'folder') => (relative: string): MentionCandidate => {
      const parent = relative.slice(0, relative.lastIndexOf('/'));
      return {
        kind, id: `${projectPath}/${relative}`, name: baseName(relative), at: 0, near: true, projectPath,
        detail: [tr(`mention.kind.${kind}`), parent].filter(Boolean).join(' · '),
      };
    };
    return [...files.map(entry('file')), ...[...folders].map(entry('folder'))];
  }, [files, projectPath, tr]);

  const people = useMemo(() => {
    const agents = reg?.agents ?? [];
    const channels = new Map<string, MentionCandidate>();
    for (const agent of agents) {
      for (const chat of agent.chats) {
        const name = titles[chat.chat];
        if (name && chat.chat !== '*') channels.set(chat.chat, { kind: 'channel', id: chat.chat, name, at: 0, near: false, detail: [tr('mention.kind.channel'), chat.channel.split(':')[0]].join(' · ') });
      }
    }
    return [
      ...agents.map((a): MentionCandidate => ({ kind: 'agent', id: a.id, name: a.name, at: 0, near: false, detail: tr('mention.kind.agent') })),
      ...channels.values(),
    ];
  }, [reg, titles, tr]);

  return useMemo(() => [...things, ...people, ...tree], [things, people, tree]);
}

export function MentionMenu({ query, topicId, projectPath, onSelect, onClose, inputRef, ref }: MentionMenuProps) {
  const tr = useT();
  const all = useMentionCandidates(topicId, projectPath);
  const cut = useProjectFilesCut(projectPath);
  const archive = useArchive(true);
  const found = useMemo(() => searchMentions(all, query), [all, query]);
  // The row picked for one query: a new query starts from its first row.
  const [picking, setPicking] = useState({ query, index: 0 });
  const index = picking.query === query ? picking.index : 0;
  const setIndex = (next: number) => setPicking({ query, index: next });
  const selected = Math.min(index, Math.max(0, found.length - 1));
  // A query of several words that names nothing is a sentence: the menu steps aside.
  const visible = found.length > 0 || !/\s/.test(query);

  const pick = (thing: MentionCandidate) => onSelect({
    kind: thing.kind, id: thing.id, name: thing.name, ...(thing.projectPath ? { projectPath: thing.projectPath } : {}),
  });

  useImperativeHandle(ref, () => ({
    onKey(e) {
      if (!visible || isComposingKey(e)) return false;
      if (e.key === 'Escape') { onClose(); }
      else if (found.length === 0) return false;
      else if (e.key === 'ArrowDown') setIndex((selected + 1) % found.length);
      else if (e.key === 'ArrowUp') setIndex((selected - 1 + found.length) % found.length);
      else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') pick(found[selected]!);
      else return false;
      e.preventDefault();
      return true;
    },
  }));

  return (
    <SuggestionMenu
      visible={visible}
      items={found}
      getKey={(thing) => `${thing.kind}:${thing.id}`}
      selectedIndex={selected}
      onClose={onClose}
      inputRef={inputRef}
      headerIcon={<AtSign size={12} className="text-app-text-secondary" />}
      headerLabel={tr('mention.header')}
      hint={tr('mention.hint')}
      // Nothing found while the closed chats are on their way is not «no results».
      loading={archive.pending && found.length === 0}
      loadingLabel={tr('mention.archiveWait')}
      emptyLabel={tr('mention.empty')}
      footer={archive.slow && found.length > 0 ? <div role="status" className="px-3 py-1 text-mini text-app-text-muted">{tr('mention.archiveWait')}</div>
        : cut ? <div data-testid="mention-files-cut" className="px-3 py-1 text-mini text-app-text-muted">{tr('mention.filesCut')}</div> : undefined}
      // Above the composer, which stands on the on-screen keyboard: a share of what is left in view.
      maxHeightClass="max-h-[min(20rem,calc(var(--visible-h,100dvh)*0.45))]"
      rootAttrs={{ 'data-mention-menu': true }}
      renderItem={(thing, idx, { selected: active }) => {
        const Icon = MENTION_ICON[thing.kind];
        return (
          <div data-mention-idx={idx} className="px-1">
            <NewTabOption
              id={`mention-option-${idx}`}
              active={active}
              forgetLabel=""
              onHover={() => setIndex(idx)}
              row={{
                key: `${thing.kind}:${thing.id}`, icon: <Icon size={16} />, text: thing.name, detail: thing.detail,
                kind: thing.kind, value: thing.id, mark: query, enter: tr('mention.insert'), run: () => pick(thing),
              }}
            />
          </div>
        );
      }}
    />
  );
}
