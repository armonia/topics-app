import {
  nativeModelId,
  taskModelSelection,
  taskProviderForModel,
  topicsRoute,
  TaskProviderPendingError,
} from '../../shared/task-coding-models';
import { EFFORT_TIERS } from '../../shared/effort';
import { providerHoldKey } from '../../shared/provider-hold';
import type { ProvidersSnapshot } from '../../shared/types';
import { claudeEarlyStop, isProviderHeld } from '../lib/provider-hold';
import { claudeModelGenerations, familyOf } from '../../scripts/lib/auth/claude-models';
import type { AIProvider } from '../providers/types';
import { readCodexModels } from '../providers/codex/models';
import { pickCodingTaskPlan, prefer, supportedEfforts, type CodingModel } from './task-auto-plan';
import { askLocalFilesVerdict } from './task-local-files-verdict';

const CLAUDE_TASK_RUNTIMES = new Set(['topics', 'claude-code']);
const CLAUDE_DESCRIPTIONS: Record<string, string> = {
  haiku: 'Fast affordable model for bounded routine tasks.',
  sonnet: 'Balanced coding workhorse for everyday multi-file work.',
  opus: 'Highly capable model for complex and demanding coding work.',
  fable: 'Highest capability for the hardest reasoning and complex coding work.',
};

/** The engine lists Haiku by its dated id (`claude-haiku-4-5-20251001`), which
 *  the family parser does not read: undescribed, the cheap tier was never the
 *  classifier nor a candidate the classifier could tell apart. */
const DATED_SUFFIX = /-\d{8}$/;

/** Whether a runtime is one an unconstrained Auto may still pick: the default
 *  `() => false` is "nothing is held", so an absent predicate changes nothing. */
type HeldCheck = (provider: string) => boolean;

/** AGPT-01: excludes ANY held provider from the candidate pool, not only
 *  Claude. ACP sessions currently omit the Topics bridge, so they are not
 *  automatic task candidates either. */
export function automaticTaskModels(snapshot: ProvidersSnapshot | null, codexModels: ReturnType<typeof readCodexModels>, isHeld: HeldCheck = () => false): CodingModel[] {
  const claudeCatalog = (snapshot?.providers ?? [])
    .filter(entry => CLAUDE_TASK_RUNTIMES.has(entry.name))
    .flatMap(entry => entry.models);
  const generations = claudeModelGenerations(claudeCatalog);
  return (snapshot?.providers ?? []).flatMap((entry): CodingModel[] => {
    if (entry.status !== 'ready' || isHeld(entry.name)) return [];
    if (entry.name === 'codex') return codexModels.filter(model => entry.models.includes(model.slug)).map(model => ({ ...model, provider: entry.name }));
    if (!CLAUDE_TASK_RUNTIMES.has(entry.name)) return [];
    return entry.models.filter(model => model.startsWith('claude-') && generations[model]?.generation === 'current').map(slug => ({
      slug, provider: entry.name, description: CLAUDE_DESCRIPTIONS[familyOf(slug.replace(DATED_SUFFIX, '')) ?? ''] ?? 'Available Claude coding model.',
      defaultEffort: 'medium', efforts: [...EFFORT_TIERS],
    }));
  });
}

/** Keep the planner's runtime binding through topic creation; model IDs are not provider IDs. */
export function automaticTaskProvider(provider: string, model: string | undefined, snapshot: ProvidersSnapshot | null): string {
  const entry = snapshot?.providers.find(p => p.name === provider);
  if (entry?.status === 'loading') throw Object.assign(new Error(`Waiting for ${provider} provider discovery.`), { code: 'task_provider_pending' });
  const supported = provider === 'codex' || CLAUDE_TASK_RUNTIMES.has(provider);
  // A supported runtime whose catalog is not ready (never discovered, errored
  // or still coming up after a boot) is a wait, not a verdict: the card stays
  // queued and the next tick retries once the catalog is ready.
  if (supported && entry?.status !== 'ready') {
    throw new TaskProviderPendingError(provider, `The ${provider} model catalog is not ready yet, so ${model ?? 'the model'} cannot start. The card stays queued.`);
  }
  if (entry?.status !== 'ready' || !model || !entry.models.includes(model) || !supported) {
    throw Object.assign(new Error(`The selected coding runtime ${provider} is unavailable for ${model ?? 'this model'}. Refresh its connection and retry.`), { code: 'task_model_unavailable' });
  }
  return provider;
}

/** General Auto compares eligible runtimes; a legacy provider alias still restricts its catalog.
 *  MSEL-06: the switch no longer filters the ballot. The GPT models stay
 *  candidates with the switch ON, and the route of the model that wins is
 *  decided after the pick (`topicsRoute`, by the topic identity): a Claude
 *  model the engine serves runs there, anything else runs direct. The engine
 *  itself is the router, not a target: a model a Claude Code target reaches is
 *  offered on that target, and the engine's own entries join, with no pin, for
 *  the models no target covers. Only a legacy `topics:` selection, which
 *  already meant "run native", keeps the pin.
 *  The classifier itself, with the switch ON and the engine ready, is chosen
 *  among the models the engine serves and runs there: with the GPT models back
 *  on the ballot the cheapest one would otherwise be a `codex exec` per card. */
export async function pickAutomaticTaskModel(
  task: { text: string; description?: string | null },
  selection: string | null | undefined,
  deps: {
    snapshot: ProvidersSnapshot | null;
    getProvider: (name: string) => AIProvider | undefined;
    isHeld?: HeldCheck;
    topicsRouting?: boolean;
    requiredEffort?: string;
    codexModels?: typeof readCodexModels;
    log?: (message: string) => void;
  },
) {
  const restrictedProvider = taskModelSelection(selection).provider;
  if (restrictedProvider) taskProviderForModel(selection, deps.snapshot, deps.topicsRouting);
  const isHeld = deps.isHeld ?? (() => false);
  const eligible = automaticTaskModels(deps.snapshot, (deps.codexModels ?? readCodexModels)(), isHeld)
    .filter(model => !restrictedProvider || model.provider === restrictedProvider);
  const viaEngine = !!deps.topicsRouting && restrictedProvider !== 'topics';
  const routesThroughEngine = (model: CodingModel) => viaEngine
    && topicsRoute(true, { provider: model.provider, model: model.slug }, deps.snapshot, 'task').via === 'topics';
  const targets = eligible.filter(model => model.provider !== 'topics');
  // The engine is up but no Claude target is ready yet: a target still in
  // discovery is worth the wait, since picking it keeps the card's pin
  // meaningful OFF.
  if (viaEngine && !targets.some(model => model.provider !== 'codex') && eligible.some(model => model.provider === 'topics')) {
    const discovering = deps.snapshot?.providers.find(p => p.status === 'loading' && p.name !== 'topics'
      && CLAUDE_TASK_RUNTIMES.has(p.name) && !isHeld(p.name));
    if (discovering) throw new TaskProviderPendingError(discovering.name);
  }
  // Offering the targets alone dropped whole tiers the engine serves, and with
  // Haiku the cheap classifier. A target covers an engine entry under its
  // alias too (the CLI lists Haiku as `claude-haiku-4-5`, the engine by its
  // dated id), or the same model would sit on the ballot twice.
  const models = viaEngine
    ? [...targets, ...eligible.filter(model => model.provider === 'topics' && !targets.some(target => nativeModelId(target.slug) === model.slug))]
    : eligible;
  if (!models.length && deps.snapshot?.providers.some(p => p.status === 'loading'
    && (restrictedProvider ? p.name === restrictedProvider : !isHeld(p.name) && (p.name === 'codex' || p.name === 'topics' || CLAUDE_TASK_RUNTIMES.has(p.name))))) {
    throw Object.assign(new Error('Waiting for coding provider discovery.'), { code: 'task_provider_pending' });
  }
  const engineServed = models.filter(model => model.provider === 'topics' || routesThroughEngine(model));
  const plan = await pickCodingTaskPlan(task, {
    models, requiredEffort: deps.requiredEffort,
    judges: engineServed.length ? engineServed : undefined,
    complete: async (prompt, options, providerName) => {
      // The classifier runs where its model is routed: the engine for a Claude
      // Code target it serves (an alias under its catalog id), else its runtime.
      const judged = models.find(model => model.provider === providerName && model.slug === options.model);
      const runtime = judged && routesThroughEngine(judged) ? 'topics' : providerName;
      const provider = deps.getProvider(runtime);
      if (!provider?.connected) throw new Error(`${runtime} is disconnected`);
      return (await provider.complete([{ role: 'user', content: prompt }], { ...options, purpose: 'task-plan' })).content ?? '';
    },
    log: deps.log,
  });
  // Picked from the engine's own catalog: no pin. The topic gate routes the
  // model-only card through the engine, and OFF later resolves the model afresh.
  if (viaEngine && plan.provider === 'topics') return { model: plan.model, effort: plan.effort, weight: plan.weight };
  return plan;
}

/** The dispatcher's three questions about Automatic, answered from the live
 *  snapshot and the provider holds: which runtime a selection resolves to,
 *  whether any runtime is free, and the pick itself. server.ts injects only
 *  the readers, so the wiring a test drives is the one production runs. */
export function automaticDispatchHooks(env: {
  snapshot: () => ProvidersSnapshot;
  getProvider: (name: string) => AIProvider | undefined;
  codexModels?: typeof readCodexModels;
  log?: (message: string) => void;
}) {
  const codexModels = env.codexModels ?? readCodexModels;
  return {
    resolveTaskProvider: (model?: string | null, topicsRouting?: boolean) => taskProviderForModel(model, env.snapshot(), topicsRouting),
    // AGPT-01 extended: an unconstrained Auto task may start on ANY ready
    // runtime that is not held right now, whichever one that is.
    automaticModelAvailable: () => {
      const snapshot = env.snapshot();
      return automaticTaskModels(snapshot, codexModels(), provider => isProviderHeld(provider)).length > 0
        || snapshot.providers.some(provider => provider.status === 'loading' && !isProviderHeld(provider.name));
    },
    /** The cheapest ready classifier's verdict on whether a card must touch this machine's own files; null = no answer. */
    classifyLocalFiles: async (task: { text: string; description?: string | null }): Promise<boolean | null> => {
      const pool = automaticTaskModels(env.snapshot(), codexModels(), provider => isProviderHeld(provider))
        .filter(model => supportedEfforts(model).length > 0);
      if (!pool.length) return null;
      const judge = prefer(pool, [/affordable|cheapest/i, /fast/i, /balanced|everyday/i]);
      return askLocalFilesVerdict(task, {
        model: judge.slug, provider: judge.provider,
        effort: supportedEfforts(judge).includes('low') ? 'low' : supportedEfforts(judge)[0],
        complete: async (prompt, options, providerName) => {
          const provider = env.getProvider(providerName);
          if (!provider?.connected) throw new Error(`${providerName} is disconnected`);
          return (await provider.complete([{ role: 'user', content: prompt }], { ...options, purpose: 'task-plan' })).content ?? '';
        },
      });
    },
    pickAutoModel: async (
      task: { text: string; description?: string | null },
      selection?: string,
      options?: { effort?: string; topicsRouting?: boolean; avoidProvider?: string },
    ) => {
      // The same early stop the dispatcher applies, lifted with it when a person lifts it.
      const claudeApproachingLimit = claudeEarlyStop() !== null;
      const pick = (avoid?: string) => pickAutomaticTaskModel(task, selection, {
        snapshot: env.snapshot(),
        getProvider: env.getProvider,
        // Any provider under its own hold is excluded, not only Claude. Claude
        // keeps one extra reason: the approaching-limit window has no Codex
        // equivalent (Codex has no usage endpoint). `avoid` is the provider that
        // just left this card empty: skipped for this pick only.
        isHeld: provider => isProviderHeld(provider) || (providerHoldKey(provider) === 'claude' && claudeApproachingLimit) || (!!avoid && provider === avoid),
        // MSEL-06: the switch decides the route of the pick and of the classifier, not the ballot.
        topicsRouting: options?.topicsRouting,
        requiredEffort: options?.effort && options.effort !== 'auto' ? options.effort : undefined,
        codexModels,
        log: env.log,
      });
      if (!options?.avoidProvider) return pick();
      // Nothing else is ready: the same provider again beats a card that never starts.
      try { return await pick(options.avoidProvider); } catch { return pick(); }
    },
  };
}

/** Whether a runtime's READY catalog lacks a model a card pinned. Anything else
 *  (catalog not ready, runtime unknown, model present) is `false`: only a
 *  discovered catalog can say the model is gone. */
export function pinnedModelMissing(provider: string, model: string, snapshot: ProvidersSnapshot | null): boolean {
  const entry = snapshot?.providers.find(p => p.name === provider);
  if (!entry || entry.status !== 'ready' || !(provider === 'codex' || CLAUDE_TASK_RUNTIMES.has(provider))) return false;
  return !entry.models.includes(model) && !entry.models.includes(nativeModelId(model));
}
