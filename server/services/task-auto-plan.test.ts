/** @covers AGPT-01 AGPT-02 AICTRL-01 MSEL-06 */
import { describe, expect, test } from 'bun:test';
import { pickCodingTaskPlan, TASK_CLASSIFIER_TIMEOUT_MS, type CodingModel } from './task-auto-plan';
import { pickAutomaticTaskModel, automaticTaskModels, automaticTaskProvider } from './task-auto-model';
import { resolveDispatchTopicIdentity } from './dispatch-topic-identity';
import type { AIProvider, CompletionOptions } from '../providers/types';
import type { ProvidersSnapshot } from '../../shared/types';

const models: CodingModel[] = [
  { provider: 'codex', slug: 'gpt-6-astra', description: 'Most capable for demanding work', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { provider: 'codex', slug: 'gpt-5.6-sol', description: 'Reliable workhorse', defaultEffort: 'low', efforts: ['low', 'medium', 'high'] },
  { provider: 'codex', slug: 'gpt-5.6-luna', description: 'Fast and affordable', defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] },
];

describe('Codex task planning', () => {
  for (const [text, model, effort, weight] of [
    ['Correct one label and its focused test', 'gpt-5.6-luna', 'low', 'light'],
    ['Implement a normal multi-file CRUD feature', 'gpt-5.6-sol', 'medium', 'light'],
    ['Resolve an ambiguous consistency failure across replicas', 'gpt-6-astra', 'high', 'light'],
    ['Run the full large browser matrix', 'gpt-5.6-sol', 'low', 'heavy'],
  ] as const) {
    test(`accepts available model/effort for: ${text}`, async () => {
      let calls = 0;
      const plan = await pickCodingTaskPlan({ text }, { models, complete: async (prompt, options) => {
        calls++;
        expect(prompt).toContain(text);
        expect(prompt).toContain('correctness requirements');
        expect(prompt).toContain('difficult reasoning alone is light');
        expect(options).toEqual({ model: 'gpt-5.6-luna', reasoningEffort: 'low', timeoutMs: TASK_CLASSIFIER_TIMEOUT_MS, isolated: true });
        return JSON.stringify({ model, effort, weight });
      } });
      expect(calls).toBe(1);
      expect(plan).toMatchObject({ model, effort, weight });
    });
  }

  for (const answer of ['bad JSON', '{"model":"claude-opus-5","effort":"medium","weight":"light"}', '{"model":"gpt-not-available","effort":"high","weight":"light"}', '{"model":"gpt-5.6-luna","effort":"ultra","weight":"light"}', '{"model":"gpt-6-astra","effort":"ultra","weight":"light"}', '{"model":"gpt-6-astra","effort":"high"}']) {
    test(`invalid response uses a logged available fallback: ${answer}`, async () => {
      const logs: string[] = [];
      const plan = await pickCodingTaskPlan({ text: 'task' }, { models, complete: async () => answer, log: m => logs.push(m) });
      expect(plan).toMatchObject({ model: 'gpt-5.6-sol', effort: 'medium', weight: null, locality: null });
      expect(logs[0]).toContain('fallback');
    });
  }

  for (const [locality, expected] of [['generic', 'generic'], ['local', 'local'], ['nowhere', null], [undefined, null]] as const) {
    test(`locality ${JSON.stringify(locality)} from the classifier reads as ${expected}`, async () => {
      const plan = await pickCodingTaskPlan({ text: 'task' }, {
        models, complete: async () => JSON.stringify({ model: 'gpt-5.6-luna', effort: 'low', weight: 'light', locality }),
      });
      expect(plan).toMatchObject({ model: 'gpt-5.6-luna', effort: 'low', weight: 'light', locality: expected });
    });
  }

  test('timeout/failure uses the same supported fallback without another classification', async () => {
    let calls = 0;
    const plan = await pickCodingTaskPlan({ text: 'task' }, { models: [models[2]!], complete: async () => { calls++; throw new Error('timeout'); } });
    expect(plan).toMatchObject({ model: 'gpt-5.6-luna', effort: 'medium', weight: null });
    expect(calls).toBe(1);
  });

  test('empty catalog cannot invent a model or call a classifier', async () => {
    await expect(pickCodingTaskPlan({ text: 'task' }, { models: [], complete: async () => { throw new Error('must not run'); } })).rejects.toThrow('No eligible coding model');
  });

  test('bounds task input, preserves it as data and supports non-GPT Codex IDs', async () => {
    const future = { ...models[2]!, slug: 'o-next-account' };
    const plan = await pickCodingTaskPlan({ text: 'T'.repeat(1000), description: 'D'.repeat(10000) }, {
      models: [future], complete: async (prompt, options) => {
        expect(options.model).toBe('o-next-account');
        expect(prompt).not.toContain('D'.repeat(4001));
        expect(prompt).not.toContain('T'.repeat(401));
        return '{"model":"o-next-account","effort":"low","weight":"light"}';
      },
    });
    expect(plan.model).toBe('codex:o-next-account');
  });
});

describe('automatic host provider routing', () => {
  const snapshot = (defaultProvider: string) => ({ defaultProvider, providers: [
    { name: 'codex', status: 'ready', models: models.map(m => m.slug) },
    { name: 'claude-code', status: 'ready', models: ['claude-opus-5'] },
  ] }) as ProvidersSnapshot;
  for (const [selection, defaultProvider] of [[undefined, 'codex'], ['codex', 'claude-code'], ['codex:auto', 'claude-code']] as const) {
    test(`Codex ${selection ?? 'default'} never uses Claude to classify`, async () => {
      const accessed: string[] = [];
      const options: CompletionOptions[] = [];
      const plan = await pickAutomaticTaskModel({ text: 'Task' }, selection, {
        snapshot: snapshot(defaultProvider), codexModels: () => models,
        getProvider: name => {
          accessed.push(name);
          if (name !== 'codex') throw new Error('Claude is held: must not be consulted');
          return { connected: true, complete: async (_messages: unknown, opts: CompletionOptions) => {
            options.push(opts); return { content: '{"model":"gpt-5.6-sol","effort":"medium","weight":"light"}' };
          } } as unknown as AIProvider;
        },
      });
      expect(plan.model).toBe('gpt-5.6-sol');
      expect(accessed).toEqual(['codex']);
      expect(options[0]?.model).toBe('gpt-5.6-luna');
    });
  }

  // The legacy `topics:` prefix also reads as the switch ON, so the dispatcher
  // hands this selection over with topicsRouting true.
  for (const topicsRouting of [undefined, true]) test(`Topics automatic stays inside Topics even when Codex is the default (switch ${topicsRouting ? 'ON' : 'unset'})`, async () => {
    const current = { defaultProvider: 'codex', providers: [
      { name: 'topics', status: 'ready', models: ['claude-opus-5'] },
      { name: 'codex', status: 'ready', models: models.map(model => model.slug) },
    ] } as ProvidersSnapshot;
    const accessed: string[] = [];
    const plan = await pickAutomaticTaskModel({ text: 'Task' }, 'topics:auto', {
      snapshot: current, codexModels: () => models, topicsRouting,
      getProvider: name => {
        accessed.push(name);
        return { connected: true, complete: async () => ({ content: '{"provider":"topics","model":"claude-opus-5","effort":"medium","weight":"light"}' }) } as unknown as AIProvider;
      },
    });
    expect(plan).toMatchObject({ provider: 'topics', model: 'claude-opus-5' });
    expect(accessed).toEqual(['topics']);
  });

  test('missing Codex catalog never falls back across providers', async () => {
    const accessed: string[] = [];
    await expect(pickAutomaticTaskModel({ text: 'Task' }, 'codex', {
      snapshot: snapshot('claude-code'), codexModels: () => [],
      getProvider: name => { accessed.push(name); return undefined; },
    })).rejects.toThrow('No eligible coding model');
    expect(accessed).toEqual([]);
  });
});

describe('general automatic catalog and constraints', () => {
  test('task-capable jcode stays manual because the automatic resolver cannot execute it', async () => {
    const current = { defaultProvider: 'jcode', providers: [
      { name: 'jcode', status: 'ready', models: ['claude-opus-5'], capabilities: ['coding-tasks'] },
    ] } as ProvidersSnapshot;
    expect(automaticTaskModels(current, [])).toEqual([]);
    await expect(pickAutomaticTaskModel({ text: 'Task' }, 'jcode:auto', {
      snapshot: current,
      codexModels: () => [],
      getProvider: () => { throw new Error('must not classify'); },
    })).rejects.toThrow('No eligible coding model');
  });

  test('selected runtime remains Topics when an excluded ACP runtime shares the same model ID', async () => {
    const snapshot = { defaultProvider: 'jcode', providers: [
      { name: 'topics', status: 'ready', models: ['claude-opus-5'] },
      { name: 'jcode', status: 'ready', models: ['claude-opus-5'] },
    ] } as ProvidersSnapshot;
    const plan = await pickAutomaticTaskModel({ text: 'Task' }, undefined, {
      snapshot, codexModels: () => [],
      getProvider: () => ({ connected: true, complete: async () => ({ content: '{"provider":"topics","model":"claude-opus-5","effort":"high","weight":"light"}' }) }) as unknown as AIProvider,
    });
    expect(plan.provider).toBe('topics');
    expect(automaticTaskProvider(plan.provider!, plan.model, snapshot)).toBe('topics');
    expect(() => automaticTaskProvider('jcode', plan.model, snapshot)).toThrow('unavailable');
    snapshot.providers[0]!.status = 'loading';
    expect(() => automaticTaskProvider(plan.provider!, plan.model, snapshot)).toThrow('Waiting for topics');
  });
  const snapshot = { defaultProvider: 'topics', providers: [
    { name: 'topics', status: 'ready', models: ['claude-sonnet-5', 'claude-opus-5', 'claude-haiku-4-5'] },
    { name: 'codex', status: 'ready', models: models.map(m => m.slug) },
    { name: 'openai', status: 'ready', models: ['gpt-api-only'] },
    { name: 'gemini', status: 'ready', models: ['gemini-agent'] },
  ] } as ProvidersSnapshot;

  test('Auto can select either provider from one coding catalog, irrespective of the default', async () => {
    for (const chosen of ['claude-opus-5', 'gpt-5.6-sol']) {
      const plan = await pickAutomaticTaskModel({ text: 'A demanding task' }, undefined, {
        snapshot, codexModels: () => models,
        getProvider: () => ({ connected: true, complete: async (_messages: unknown, options: CompletionOptions) => {
          expect(options.model).toBe('claude-haiku-4-5');
          return { content: JSON.stringify({ model: chosen, effort: 'high', weight: 'light' }) };
        } }) as unknown as AIProvider,
      });
      expect(plan.model).toBe(chosen);
    }
    const availableModels = automaticTaskModels(snapshot, models);
    expect(availableModels.some(m => m.provider === 'topics')).toBe(true);
    expect(availableModels.some(m => m.provider === 'codex')).toBe(true);
    expect(availableModels.some(m => m.provider === 'openai' || m.provider === 'gemini')).toBe(false);
  });

  test('a Claude hold removes Claude execution candidates and its classifier', async () => {
    const accessed: string[] = [];
    const plan = await pickAutomaticTaskModel({ text: 'Task' }, undefined, {
      snapshot, isHeld: provider => provider === 'topics', codexModels: () => models,
      getProvider: name => {
        accessed.push(name);
        return { connected: true, complete: async (messages: Array<{ content: string }>) => {
          expect(messages[0]?.content).not.toContain('claude-opus-5');
          return { content: '{"model":"gpt-5.6-sol","effort":"low","weight":"light"}' };
        } } as unknown as AIProvider;
      },
    });
    expect(plan.model).toBe('gpt-5.6-sol');
    expect(accessed).toEqual(['codex']);
  });

  test('AGPT-01 extended: a Codex hold removes Codex execution candidates and its classifier', async () => {
    const accessed: string[] = [];
    const plan = await pickAutomaticTaskModel({ text: 'Task' }, undefined, {
      snapshot, isHeld: provider => provider === 'codex', codexModels: () => models,
      getProvider: name => {
        accessed.push(name);
        return { connected: true, complete: async (messages: Array<{ content: string }>) => {
          expect(messages[0]?.content).not.toContain('gpt-5.6-sol');
          expect(messages[0]?.content).not.toContain('gpt-6-astra');
          return { content: '{"model":"claude-opus-5","effort":"low","weight":"light"}' };
        } } as unknown as AIProvider;
      },
    });
    expect(plan.model).toBe('claude-opus-5');
    expect(accessed).toEqual(['topics']);
  });

  // MSEL-06 (tasks 1.7): the switch no longer filters the ballot. Codex stays
  // a candidate, a Claude pick goes through the engine, and the classifier is a
  // model the engine serves, never the cheap GPT (`gpt-6-luna`, «Fast and
  // affordable»), which would be a `codex exec` per card.
  test('Automatic with the Topics switch ON keeps Codex on the ballot and judges on the engine', async () => {
    const fleet = { defaultProvider: 'codex', providers: [
      { name: 'topics', status: 'ready', models: ['claude-sonnet-5', 'claude-opus-5'] },
      { name: 'claude-code', status: 'ready', models: ['claude-sonnet-5', 'claude-opus-5'] },
      { name: 'codex', status: 'ready', models: ['gpt-6.1-sol', 'gpt-6-luna'] },
    ] } as ProvidersSnapshot;
    const codexModels = () => [
      { slug: 'gpt-6.1-sol', description: 'Latest frontier agentic coding model.', defaultEffort: 'medium', efforts: ['low', 'medium', 'high'] },
      { slug: 'gpt-6-luna', description: 'Fast and affordable', defaultEffort: 'low', efforts: ['low', 'medium'] },
    ];
    for (const [vote, provider, executor] of [
      ['{"provider":"codex","model":"gpt-6.1-sol","effort":"medium","weight":"light"}', 'codex', 'codex'],
      ['{"provider":"claude-code","model":"claude-opus-5","effort":"medium","weight":"light"}', 'claude-code', 'topics'],
    ] as const) {
      const calls: Array<{ runtime: string; judge: string; ballot: string[] }> = [];
      const plan = await pickAutomaticTaskModel({ text: 'Task' }, undefined, {
        snapshot: fleet, topicsRouting: true, codexModels,
        getProvider: (runtime) => ({ connected: true, complete: async (messages: Array<{ content: string }>, options: CompletionOptions) => {
          const catalog = JSON.parse(messages[0]!.content.split('Account catalog: ')[1]!.split('\nTask data')[0]!) as Array<{ provider: string; model: string }>;
          calls.push({ runtime, judge: String(options.model), ballot: catalog.map(m => `${m.provider}/${m.model}`) });
          return { content: vote };
        } }) as unknown as AIProvider,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.ballot).toContain('codex/gpt-6.1-sol');
      expect(calls[0]!.ballot).toContain('codex/gpt-6-luna');
      // The engine is the router, not a target the ballot offers.
      expect(calls[0]!.ballot.some(m => m.startsWith('topics/'))).toBe(false);
      expect(calls[0]!.runtime).toBe('topics');
      expect(calls[0]!.judge.startsWith('claude-')).toBe(true);
      expect(plan.provider).toBe(provider);
      expect(resolveDispatchTopicIdentity({ provider: plan.provider, model: plan.model, topicsRouting: true }, fleet).executor).toBe(executor);
    }
  });

  // Offering Claude Code targets only dropped the cheap tier the engine
  // serves, and the classifier with it: Sonnet judged every Automatic
  // dispatch with the switch ON.
  test('Automatic with the Topics switch ON also offers the engine models no Claude Code target covers, unpinned', async () => {
    const fleet = { defaultProvider: 'topics', providers: [
      { name: 'claude-code', status: 'ready', models: ['claude-sonnet-5'] },
      { name: 'codex', status: 'ready', models: ['gpt-5.5'] },
      { name: 'topics', status: 'ready', models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001'] },
    ] } as ProvidersSnapshot;
    const calls: Array<{ judge: string; ballot: string[] }> = [];
    const plan = await pickAutomaticTaskModel({ text: 'Fix a typo in the README' }, undefined, {
      snapshot: fleet, topicsRouting: true,
      codexModels: () => [{ ...models[1]!, slug: 'gpt-5.5' }],
      getProvider: name => ({ connected: true, complete: async (messages: Array<{ content: string }>, options: CompletionOptions) => {
        const catalog = JSON.parse(messages[0]!.content.split('Account catalog: ')[1]!.split('\nTask data')[0]!) as Array<{ provider: string; model: string }>;
        calls.push({ judge: `${name}/${options.model}`, ballot: catalog.map(m => `${m.provider}/${m.model}`) });
        return { content: '{"provider":"topics","model":"claude-haiku-4-5-20251001","effort":"low","weight":"light"}' };
      } }) as unknown as AIProvider,
    });
    // Sonnet stays pinned to its Claude Code target; the engine adds only what no target covers.
    expect(calls).toEqual([{ judge: 'topics/claude-haiku-4-5-20251001', ballot: ['claude-code/claude-sonnet-5', 'codex/gpt-5.5', 'topics/claude-haiku-4-5-20251001'] }]);
    expect(plan).toEqual({ model: 'claude-haiku-4-5-20251001', effort: 'low', weight: 'light', locality: null });
  });

  // The production catalogs name Haiku differently: the CLI by its alias, the
  // engine by its dated id. The alias is routable, so Haiku is a Claude Code
  // target like Sonnet, and the engine's dated id must not join it as a twin.
  // The classifier stays on the engine, as the dated id kept it: judging on the
  // Claude Code target spawned a `claude -p` for every Automatic dispatch.
  test('Automatic with the Topics switch ON offers a model once when the target names it by its alias, and the engine classifies', async () => {
    const fleet = { defaultProvider: 'topics', providers: [
      { name: 'claude-code', status: 'ready', models: ['claude-sonnet-5', 'claude-haiku-4-5'] },
      { name: 'topics', status: 'ready', models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001'] },
    ] } as ProvidersSnapshot;
    const calls: Array<{ judge: string; ballot: string[] }> = [];
    const plan = await pickAutomaticTaskModel({ text: 'Fix a typo in the README' }, undefined, {
      snapshot: fleet, topicsRouting: true, codexModels: () => [],
      getProvider: name => ({ connected: true, complete: async (messages: Array<{ content: string }>, options: CompletionOptions) => {
        const catalog = JSON.parse(messages[0]!.content.split('Account catalog: ')[1]!.split('\nTask data')[0]!) as Array<{ provider: string; model: string }>;
        calls.push({ judge: `${name}/${options.model}`, ballot: catalog.map(m => `${m.provider}/${m.model}`) });
        return { content: '{"provider":"claude-code","model":"claude-haiku-4-5","effort":"low","weight":"light"}' };
      } }) as unknown as AIProvider,
    });
    // The engine runs the alias under its catalog id (NativeProvider.complete).
    expect(calls).toEqual([{ judge: 'topics/claude-haiku-4-5', ballot: ['claude-code/claude-sonnet-5', 'claude-code/claude-haiku-4-5'] }]);
    expect(plan).toMatchObject({ provider: 'claude-code', model: 'claude-haiku-4-5' });
    expect(resolveDispatchTopicIdentity({ provider: plan.provider, model: plan.model, topicsRouting: true }, fleet).executor).toBe('topics');
  });

  test('an explicit Codex runtime with the Topics switch ON is planned on Codex, not refused', async () => {
    const accessed: string[] = [];
    const plan = await pickAutomaticTaskModel({ text: 'Task' }, 'codex:auto', {
      snapshot, topicsRouting: true, codexModels: () => models,
      getProvider: (name) => { accessed.push(name); return { connected: true, complete: async () => ({ content: '{"model":"gpt-5.6-sol","effort":"medium","weight":"light"}' }) } as unknown as AIProvider; },
    });
    expect(plan).toMatchObject({ provider: 'codex', model: 'gpt-5.6-sol' });
    expect(accessed).toEqual(['codex']);
  });

  test('fixed effort filters execution candidates while retaining a cheap classifier', async () => {
    const plan = await pickCodingTaskPlan({ text: 'Task' }, {
      models: models.map(m => ({ ...m, provider: 'codex' })), requiredEffort: 'max',
      complete: async (prompt, options) => {
        expect(options.model).toBe('gpt-5.6-luna');
        expect(prompt).not.toContain('"model":"gpt-5.6-sol"');
        expect(prompt).toContain('fixed effort to max');
        return '{"model":"gpt-6-astra","effort":"max","weight":"light"}';
      },
    });
    expect(plan).toMatchObject({ model: 'gpt-6-astra', effort: 'max', weight: 'light' });
    await expect(pickCodingTaskPlan({ text: 'Task' }, {
      models: [{ ...models[2]!, provider: 'codex' }], requiredEffort: 'max', complete: async () => 'must not run',
    })).rejects.toThrow('compatible effort');
  });
});
