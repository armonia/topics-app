/**
 * How a context source is SAID on screen. The server names its blocks in a mix
 * of English and Italian (`assemble.ts`), and those names also reach the model
 * and the logs, so the screen names them here, by id. Files keep the path.
 */
import { Bot, Brain, Layers, MessageSquare, ScrollText, Wrench, type LucideIcon } from 'lucide-react';
import type { ContextLayer } from '../../../../shared/context-layers';
import type { ContextSource } from '../../lib/api';

export const LAYER_ICON: Record<ContextLayer, LucideIcon> = {
  base: Layers, rules: ScrollText, agent: Bot, tools: Wrench, memory: Brain, turn: MessageSquare,
};

export const LAYER_COLOR: Record<ContextLayer, string> = {
  base: '#64748b',
  rules: '#22c55e',
  agent: '#f59e0b',
  tools: '#3b82f6',
  memory: '#8b5cf6',
  turn: '#06b6d4',
};

/** The source the chat's own prompt travels in. */
export const PROMPT_SOURCE = 'prompt:system';
const TOPIC_SWITCH_SOURCE = 'synthetic:topic-switch-directory';

const SOURCE_KEY: Record<string, string> = {
  [PROMPT_SOURCE]: 'prompt',
  'memory:topic': 'topicMemory',
  'pinned:messages': 'pinned',
  'project:awareness': 'project',
  'synthetic:goal': 'goal',
  'synthetic:goal-hint': 'goalHint',
  'synthetic:browser-instruction': 'browser',
  'synthetic:project-markers': 'projectMarkers',
  [TOPIC_SWITCH_SOURCE]: 'topicSwitch',
  'synthetic:output-language': 'language',
  'synthetic:plan-mode': 'planMode',
  'synthetic:global-board-snapshot': 'board',
  'synthetic:skills': 'skills',
};

/** The source's name in the reader's language; a file keeps the name the server gave it. */
export function sourceName(
  source: Pick<ContextSource, 'id' | 'label'>,
  tr: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const key = SOURCE_KEY[source.id];
  if (!key) return source.label;
  // The two variable parts live only in the server's label: "Pinned Messages (3)", "Project: demo".
  return tr(`system.harness.source.${key}`, {
    n: source.label.match(/\((\d+)\)$/)?.[1] ?? '',
    name: source.label.replace(/^Project: /, ''),
  });
}

/**
 * Which rows carry the switch: the memory, the prompt, the pinned messages and
 * the topic-switching block, all of which the server really leaves out. A
 * source already off always shows it, whatever it is, or nobody could turn it
 * back on from here. Attached files are removed instead.
 */
export function canSwitch(source: Pick<ContextSource, 'id' | 'category' | 'enabled'>): boolean {
  return !source.enabled
    || source.category === 'memory' || source.category === 'pinned'
    || source.id === PROMPT_SOURCE || source.id === TOPIC_SWITCH_SOURCE;
}
