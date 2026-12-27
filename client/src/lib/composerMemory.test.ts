/**
 * The provider, model and effort the composer remembers for a topic, so the
 * choice made once survives the next turn.
 *
 * @covers CCPROV-05
 */
import { draftBirth } from '../state/draftPane';
import { describe, it, expect } from 'bun:test';
import {
  autonomyKey,
  bornWith,
  picksOf,
  writeDraftPicks,
  effortKey,
  providerOnlyKey,
  providerOverrideKey,
  readLastProviderSelection,
  rememberEffort,
  rememberProviderSelection,
  sameSelection,
  seedAutonomy,
  seedEffort,
  seedProviderOnly,
  seedProviderOverride,
  type KeyValueStore,
} from './composerMemory';

function fakeStore(seed: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...seed };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = v; },
    removeItem: (k) => { delete data[k]; },
  };
}

const SONNET = { provider: 'claude-code', model: 'claude-sonnet-5' };
const CODEX = { provider: 'codex', model: 'gpt-5.5' };

describe('seedProviderOverride', () => {
  it('preferisce quello che il topic persiste sul server', () => {
    const store = fakeStore({ 'providerOverride:last': JSON.stringify(CODEX) });
    expect(seedProviderOverride({
      topicId: 't1', topicProvider: SONNET.provider, topicModel: SONNET.model, store,
    })).toEqual(SONNET);
  });

  it('una chat vecchia senza modello resta sul default, non eredita', () => {
    const store = fakeStore({ 'providerOverride:last': JSON.stringify(CODEX) });
    expect(seedProviderOverride({ topicId: 't1', store })).toBeNull();
  });

  it('provider senza modello non è un override', () => {
    const store = fakeStore();
    expect(seedProviderOverride({ topicId: 't1', topicProvider: 'codex', store })).toBeNull();
  });

  it('la bozza riprende la scelta fatta su di sé', () => {
    const store = fakeStore({
      [providerOverrideKey('draft:a')]: JSON.stringify(SONNET),
      'providerOverride:last': JSON.stringify(CODEX),
    });
    expect(seedProviderOverride({ topicId: 'draft:a', store })).toEqual(SONNET);
  });

  it('una chat nuova eredita l\'ultima scelta fatta altrove', () => {
    const store = fakeStore({ 'providerOverride:last': JSON.stringify(CODEX) });
    expect(seedProviderOverride({ topicId: 'draft:b', store })).toEqual(CODEX);
  });

  it('ignora una memoria corrotta o mezza scritta', () => {
    expect(seedProviderOverride({ topicId: 'draft:c', store: fakeStore({ 'providerOverride:last': '{oops' }) })).toBeNull();
    expect(seedProviderOverride({ topicId: 'draft:c', store: fakeStore({ 'providerOverride:last': '{"provider":"codex"}' }) })).toBeNull();
    expect(seedProviderOverride({ topicId: 'draft:c', store: fakeStore({ 'providerOverride:last': '{"provider":"","model":""}' }) })).toBeNull();
  });
});

describe('seedProviderOnly', () => {
  it('reads the engine a saved topic runs with no model', () => {
    expect(seedProviderOnly({ topicId: 't1', topicProvider: 'gemini', topicModel: null, store: fakeStore() })).toBe('gemini');
    expect(seedProviderOnly({ topicId: 't1', topicProvider: 'codex', topicModel: 'gpt-5.5', store: fakeStore() })).toBeNull();
    expect(seedProviderOnly({ topicId: 't1', store: fakeStore({ [providerOnlyKey('t1')]: 'gemini' }) })).toBeNull();
  });

  it('a draft keeps the engine it chose, and does not inherit the last model chosen elsewhere', () => {
    const store = fakeStore({ [providerOnlyKey('draft:g')]: 'gemini', 'providerOverride:last': JSON.stringify(CODEX) });
    expect(seedProviderOnly({ topicId: 'draft:g', store })).toBe('gemini');
    expect(seedProviderOverride({ topicId: 'draft:g', store })).toBeNull();
    expect(seedProviderOnly({ topicId: 'draft:h', store })).toBeNull();
  });
});

describe('rememberProviderSelection', () => {
  it('tornare al default cancella la memoria invece di lasciare il modello vecchio', () => {
    const store = fakeStore({ 'providerOverride:last': JSON.stringify(CODEX) });
    rememberProviderSelection(store, null);
    expect(readLastProviderSelection(store)).toBeNull();
    expect(seedProviderOverride({ topicId: 'draft:d', store })).toBeNull();
  });

  it('la scelta appena fatta è quella che la chat dopo eredita', () => {
    const store = fakeStore();
    rememberProviderSelection(store, CODEX);
    expect(seedProviderOverride({ topicId: 'draft:e', store })).toEqual(CODEX);
  });
});

describe('seedEffort', () => {
  it('il valore del topic vince', () => {
    const store = fakeStore({ 'effort:last': 'low' });
    expect(seedEffort({ topicId: 't1', topicEffort: 'high', store })).toBe('high');
  });

  it('la bozza riprende il suo, poi l\'ultimo usato', () => {
    const own = fakeStore({ [effortKey('draft:a')]: 'medium', 'effort:last': 'low' });
    expect(seedEffort({ topicId: 'draft:a', store: own })).toBe('medium');
    expect(seedEffort({ topicId: 'draft:z', store: own })).toBe('low');
  });

  it('una chat reale senza effort non eredita', () => {
    expect(seedEffort({ topicId: 't2', store: fakeStore({ 'effort:last': 'low' }) })).toBeNull();
  });

  it('rimettere il default cancella la memoria', () => {
    const store = fakeStore({ 'effort:last': 'low' });
    rememberEffort(store, null);
    expect(seedEffort({ topicId: 'draft:n', store })).toBeNull();
  });
});

describe('seedAutonomy', () => {
  it('il valore del topic vince', () => {
    const store = fakeStore({ 'autonomy:last': 'ask' });
    expect(seedAutonomy({ topicId: 't1', topicAutonomy: 'yolo', store })).toBe('yolo');
  });

  it('la bozza riprende la sua, non l\'ultima usata', () => {
    const own = fakeStore({ [autonomyKey('draft:a')]: 'ask', 'autonomy:last': 'yolo' });
    expect(seedAutonomy({ topicId: 'draft:a', store: own })).toBe('ask');
    expect(seedAutonomy({ topicId: 'draft:z', store: own })).toBeNull();
  });

  it('una chat reale senza autonomia non eredita', () => {
    expect(seedAutonomy({ topicId: 't2', store: fakeStore({ 'autonomy:last': 'yolo' }) })).toBeNull();
  });
});

describe('sameSelection', () => {
  it('confronta i valori, non l\'identità', () => {
    expect(sameSelection(null, null)).toBe(true);
    expect(sameSelection({ ...CODEX }, { ...CODEX })).toBe(true);
    expect(sameSelection(CODEX, SONNET)).toBe(false);
    expect(sameSelection(CODEX, null)).toBe(false);
  });
});

describe('what a chat is born with', () => {
  const last = { 'providerOverride:last': JSON.stringify(SONNET), 'effort:last': 'low' };

  it('a pick made for one draft beats the last choice and never replaces it', () => {
    const store = fakeStore(last);
    writeDraftPicks(store, 'draft:a', { provider: CODEX, effort: 'high' });
    expect(draftBirth.read?.('draft:a', store)).toEqual({ ...CODEX, effort: 'high' });
    expect(draftBirth.read?.('draft:b', store)).toEqual({ ...SONNET, effort: 'low' });
    expect(readLastProviderSelection(store)).toEqual(SONNET);
  });

  it('the default asked for on purpose does not fall back to the last choice', () => {
    const store = fakeStore(last);
    writeDraftPicks(store, 'draft:a', { provider: null, effort: null });
    expect(draftBirth.read?.('draft:a', store)).toEqual({});
  });

  it('an engine with no model of its own goes alone, and an unknown effort stays out', () => {
    const store = fakeStore(last);
    writeDraftPicks(store, 'draft:a', { provider: null, only: 'muse', effort: 'turbo' });
    expect(draftBirth.read?.('draft:a', store)).toEqual({ provider: 'muse' });
    expect(bornWith({ provider: null, effort: null })).toEqual({});
  });

  it('only the part chosen beside the field departs, and a project does not inherit', () => {
    const store = fakeStore(last);
    expect(picksOf({}, undefined, store)).toBeUndefined();
    expect(picksOf({ effort: 'high' }, undefined, store)).toEqual({ provider: SONNET, effort: 'high' });
    expect(picksOf({ model: { provider: CODEX } }, undefined, store)).toEqual({ provider: CODEX, effort: 'low' });
    expect(picksOf({ model: { provider: CODEX } }, '/p', store)).toEqual({ provider: CODEX, effort: null });
    expect(picksOf({ model: { provider: null } }, undefined, store)).toEqual({ provider: null, effort: 'low' });
  });
});
