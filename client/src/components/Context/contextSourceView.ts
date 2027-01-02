/**
 * How a context source is SAID on screen. The server names its blocks in a mix
 * of English and Italian (`assemble.ts`), and those names also reach the model
 * and the logs, so the screen names them here, by id. Files keep the path.
 */
import { Bot, Brain, Layers, MessageSquare, ScrollText, Wrench, type LucideIcon } from 'lucide-react';
import type { ContextLayer } from '../../../../shared/context-layers';
import type { ContextSource, ContextWarning } from '../../lib/api';
import { shortTokens } from '../../lib/formatTokens';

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
  'synthetic:open-questions': 'openQuestions',
  'synthetic:browser-instruction': 'browser',
  'synthetic:reply-shape': 'replyShape',
  'synthetic:project-markers': 'projectMarkers',
  [TOPIC_SWITCH_SOURCE]: 'topicSwitch',
  'synthetic:output-language': 'language',
  'synthetic:plan-mode': 'planMode',
  'synthetic:global-board-snapshot': 'board',
  'synthetic:skills': 'skills',
};

/**
 * Sources the server labels with a path or a file name, which reads the same in every language.
 * Every other source id the assemblers write needs an entry above: `check:ui-language` holds it.
 * @knipignore read as text by `scripts/check/ui-context-names-scan.ts`
 */
export const PATH_NAMED_SOURCES: readonly string[] = ['user:CLAUDE.md', 'user:MEMORY.md'];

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

type Say = (key: string, vars?: Record<string, string | number>) => string;

/**
 * A warning in the reader's language. The server writes it in English for the logs, so the screen rebuilds
 * the sentence from the numbers of the same answer; one it cannot rebuild stays as the server wrote it.
 */
export function warningText(
  warning: ContextWarning,
  analysis: { sources: readonly ContextSource[]; totalTokens: number; budgetLimit: number; budgetPercent: number },
  tr: Say,
  locale: string,
): string {
  if (warning.type === 'budget') {
    return tr('system.harness.warning.budget', {
      percent: analysis.budgetPercent,
      used: shortTokens(analysis.totalTokens, locale),
      limit: shortTokens(analysis.budgetLimit, locale),
    });
  }
  if (warning.type === 'large-source') {
    const source = analysis.sources.find((s) => warning.detail === `"${s.label}" is very large (${s.tokens} tokens)`);
    if (source) return tr('system.harness.warning.largeSource', { name: sourceName(source, tr), n: shortTokens(source.tokens, locale) });
  }
  return warning.detail;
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
