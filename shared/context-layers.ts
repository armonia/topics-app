/**
 * THE SIX LAYERS OF WHAT A MODEL READS, one vocabulary for the chat inspector,
 * System > Harness and the agent page. Pure: the server computes the totals once
 * in `GET /api/context/analyze` and every screen of a chat draws that answer.
 */
export const CONTEXT_LAYERS = ['base', 'rules', 'agent', 'tools', 'memory', 'turn'] as const;
export type ContextLayer = (typeof CONTEXT_LAYERS)[number];

/** How many characters of a source `/api/context/analyze` sends as `preview`: a preview, never the text to edit. */
export const CONTEXT_PREVIEW_CHARS = 200;

/** Both spellings of the project block: the envelope's id and the one the analyze route puts on the wire. */
const PROJECT_AWARENESS_IDS = ['template:project-awareness', 'project:awareness'];

/**
 * The layer a source of `assembleTopicContext` belongs to, by its id. An id
 * nobody listed falls into `base` (what Topics adds on its own), so a new block
 * is still counted and the six totals keep adding up to the whole.
 */
export function layerOfSource(source: { id: string }): ContextLayer {
  const { id } = source;
  if (id === 'synthetic:skills') return 'tools';
  if (id === 'user:MEMORY.md' || id.startsWith('memory:')) return 'memory';
  if (id === 'prompt:system') return 'agent';
  if (PROJECT_AWARENESS_IDS.includes(id)) return 'base';
  if (id === 'user:CLAUDE.md' || id.startsWith('template:')) return 'rules';
  if (id.startsWith('file:') || id.startsWith('pinned:')) return 'turn';
  return 'base';
}

/** Tokens per layer, over the sources that are on and count in the budget: the six add up to the injected total. */
export function layerTotals(
  sources: readonly { id: string; tokens: number; enabled: boolean; countInBudget: boolean }[],
): Record<ContextLayer, number> {
  const totals: Record<ContextLayer, number> = { base: 0, rules: 0, agent: 0, tools: 0, memory: 0, turn: 0 };
  for (const s of sources) {
    if (s.enabled && s.countInBudget) totals[layerOfSource(s)] += s.tokens;
  }
  return totals;
}
