/**
 * «PROVIDER E CHIAVI», THE LEVELS (model selector revision 2026-10-04, §5).
 *
 * The list of accounts (`ProvidersView`) and the detail of one
 * (`ProviderDetail`), plus the three «+» forms (an API key, an endpoint, a
 * program). Drawn inside the model selector, in place of the models, in the
 * same panel (Ribaltamento 2): ‹ and Escape go back one level, the detail to
 * the list and the list to the models. Drawn in the centred sheet when no chip
 * is on screen, the list has no ‹ and a close instead.
 *
 * One state for every level: the providers snapshot (pushed over the WS), the
 * app settings, the programs and the endpoints the server knows, and the test
 * of a provider with its 15 s watchdog.
 */
import '../../lib/i18n-settings-parts-words';
import '../../lib/i18n-first-run-words';
import '../../lib/i18n-settings-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { providersApi } from '../../lib/api';
import { providerNameForEndpoint } from '../../../../shared/direct-endpoints';
import { usePlanUsage } from '../../state/planUsage';
import { useT } from '../../hooks/useT';
import { focusableWithin } from '../../hooks/useModalDialog';
import { isTypingSurface } from '../../hooks/useMenuKeyboard';
import { stepFocus } from '../Sidebar/stepFocus';
import { claudePlanWarning, claudeSubscription, providersCountTail, subscriptionLabel } from '../Sidebar/formLevelTails';
import { signInCommand } from '../Shared/ModelSelector/useModelCatalog';
import type { ProviderCard } from './providersModel';
import { API_PROVIDERS, type ApiProviderName } from './providerFormat';
import { LevelBack, ProvidersView } from './ProvidersView';
import { SessionDefaultsSection } from './SessionDefaultsSection';
import { ProviderDetail } from './ProviderDetail';
import { useProvidersState } from './useProvidersState';
import { ApiKeyForm } from './ApiProviderSetup';
import { EndpointForm } from './DirectEndpointsPanel';
import { CliAgentRow } from './CliAgentsPanel';

/** Where a door asks the levels to open: an account, and the field to focus. */
export interface ProvidersTarget {
  account?: string;
  focus?: 'key' | 'path';
}

type View =
  | { kind: 'list' }
  | { kind: 'account'; name: string; focus?: 'key' | 'path' }
  | { kind: 'add'; what: AddWhat }
  | { kind: 'defaults' };

/** A press of Escape that belongs to something opened inside the level (a
 *  list of a `Select`), not to the level. */
function escapeBelongsToChild(root: HTMLElement): boolean {
  const active = document.activeElement as HTMLElement | null;
  const popover = active?.closest('[data-popover]');
  if (popover && !popover.contains(root)) return true;
  return !!root.querySelector('[aria-expanded="true"][aria-haspopup="listbox"]');
}

export interface ProvidersLevelsProps {
  target?: ProvidersTarget;
  /** In the selector: ‹ and Escape on the list go back to the models. */
  onBackToModels?: () => void;
  /** Closes the surface: «Accedi» opens a terminal and the panel goes away. */
  onClose: () => void;
  /** The sheet only: a close button in the list's heading. */
  closeTestId?: string;
}

export function ProvidersLevels({ target, onBackToModels, onClose, closeTestId }: ProvidersLevelsProps) {
  const tr = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  const {
    snapshot, loading, error, refresh, retry, entries, settings, saving, settingsError, save, testing, results, test, agents, setAgents,
    endpoints, loadEndpoints, names, cards, defaultError, setDefault, clearDefault, modelSharedWith,
  } = useProvidersState();
  const usage = usePlanUsage();
  const [view, setView] = useState<View>(() => (target?.account ? { kind: 'account', name: target.account, focus: target.focus } : { kind: 'list' }));
  const lastOpened = useRef<string | null>(null);

  const count = providersCountTail(snapshot, tr);
  const plan = subscriptionLabel(claudeSubscription(snapshot));
  const planWarning = claudePlanWarning(usage?.fiveHour ?? null, usage?.sevenDay ?? null, tr);

  const open = useCallback((card: ProviderCard, focus?: 'key' | 'path') => {
    lastOpened.current = card.name;
    setView({ kind: 'account', name: card.name, focus });
  }, []);

  const signIn = useCallback((command: string) => {
    onClose();
    // «Accedi» acts on the first press: a Topics terminal with the command
    // typed, not run (§5.4); without a chat it opens in the home folder.
    window.dispatchEvent(new CustomEvent('topics:open-terminal-with-command', { detail: { command } }));
  }, [onClose]);

  const act = (card: ProviderCard) => {
    if (card.action === 'signIn') {
      const command = signInCommand(card.name);
      if (command) { signIn(command); return; }
    }
    if (card.action === 'retry') { void test(card.name); return; }
    open(card, card.action === 'addKey' ? 'key' : card.action === 'setUp' ? 'path' : undefined);
  };

  const back = useCallback(() => {
    if (view.kind !== 'list') { setView({ kind: 'list' }); return true; }
    if (onBackToModels) { onBackToModels(); return true; }
    return false;
  }, [view.kind, onBackToModels]);

  // ESCAPE GOES BACK ONE LEVEL. The panel listens on the document in the
  // capture phase; this listens on the window, earlier, and lets through what
  // belongs to a list opened inside, and the last Escape of the sheet.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !rootRef.current) return;
      if (escapeBelongsToChild(rootRef.current)) return;
      if (view.kind === 'list' && !onBackToModels) return;
      event.stopPropagation();
      event.preventDefault();
      back();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [back, view.kind, onBackToModels]);

  // The focus follows the level: the card that was opened when back on the
  // list, the field a door asked for, else the level's ‹ (or its first control).
  const viewKey = view.kind === 'account' ? `account:${view.name}:${view.focus ?? ''}` : view.kind === 'add' ? `add:${view.what}` : 'list';
  const kind = view.kind;
  const focusField = view.kind === 'account' ? view.focus ?? null : null;
  useEffect(() => {
    // A field asked for by the door takes the focus itself (`autoFocus`, `focusPath`).
    if (focusField) return;
    const frame = requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) return;
      const card = kind === 'list' && lastOpened.current
        ? root.querySelector<HTMLElement>(`[data-testid="provider-card-${lastOpened.current}"] [data-testid="provider-card-open"]`)
        : null;
      const first = kind === 'add' ? root.querySelector<HTMLElement>('input') : null;
      (card ?? first ?? root.querySelector<HTMLElement>('[data-testid="level-back"]') ?? focusableWithin(root)[0])?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [viewKey, kind, focusField]);

  // ↓ ↑ walk the controls of the level, and Tab stays in it: the panel is
  // portalled to <body>, and WebKit's own Tab skips buttons.
  const onKeyDown = (event: React.KeyboardEvent) => {
    const root = rootRef.current;
    if (!root) return;
    if (event.key === 'Tab') {
      const items = focusableWithin(root);
      if (items.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const active = document.activeElement as HTMLElement | null;
      stepFocus(items, active && root.contains(active) ? active : null, event.shiftKey).focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || isTypingSurface(event.target)) return;
    const items = [...root.querySelectorAll<HTMLElement>('button:not([disabled]), summary')];
    if (items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (index + 1) % items.length
          : (index - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  let body: React.ReactNode;
  const account = view.kind === 'account' ? cards.find((card) => card.name === view.name) : undefined;
  if (view.kind === 'account' && account) {
    const endpoint = endpoints.find((item) => providerNameForEndpoint(item) === account.name);
    body = (
      <ProviderDetail
        key={account.name}
        card={account}
        entry={entries.find((entry) => entry.name === account.name)}
        snapshot={snapshot}
        agent={agents.find((agent) => agent.id === account.name)}
        endpoint={endpoint}
        settings={settings}
        saving={saving}
        error={defaultError ?? settingsError}
        focus={view.focus}
        testing={testing === account.name}
        result={results[account.name]}
        modelSharedWith={modelSharedWith(account.name)}
        onBack={() => setView({ kind: 'list' })}
        onTest={() => { void test(account.name); }}
        signInCommand={signInCommand(account.name)}
        onSignIn={signIn}
        onSave={save}
        onSetDefault={() => { void setDefault(account.name); }}
        onClearDefault={() => { void clearDefault(); }}
        onKeySaved={() => refresh(account.name)}
        onAgentsChanged={setAgents}
        onRemoveEndpoint={(id) => {
          void providersApi.deleteEndpoint(id).finally(() => {
            void loadEndpoints();
            void refresh();
            setView({ kind: 'list' });
          });
        }}
      />
    );
  } else if (view.kind === 'defaults') {
    body = (
      <div data-testid="providers-defaults-level" className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-1 border-b border-app-border px-1 py-1">
          <LevelBack label={tr('ai.providers.backToList')} onBack={() => setView({ kind: 'list' })} />
          <h2 className="min-w-0 flex-1 truncate px-1 text-compact font-semibold text-app-text">{tr('sessionDefaults.title')}</h2>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          <SessionDefaultsSection />
        </div>
      </div>
    );
  } else if (view.kind === 'add') {
    body = (
      <AddLevel what={view.what} onBack={() => setView({ kind: 'list' })}>
        <AddProviderForm
          what={view.what} state={{ names, agents, refresh, loadEndpoints, setAgents }}
          onDone={(added) => { if (added) lastOpened.current = added; setView({ kind: 'list' }); }}
        />
      </AddLevel>
    );
  } else {
    body = (
      <ProvidersView
        cards={cards}
        count={count}
        plan={plan}
        planWarning={planWarning}
        onBack={onBackToModels}
        onClose={onBackToModels ? undefined : onClose}
        closeTestId={closeTestId}
        busy={new Set(testing ? [testing] : [])}
        loading={loading}
        loadError={error && entries.length === 0 ? error.message : null}
        onRetryLoad={() => { void retry(); }}
        missingDefault={snapshot && settings?.aiProvider && !names.has(settings.aiProvider) ? settings.aiProvider : null}
        onDropMissingDefault={() => { void clearDefault(); }}
        onOpen={(card) => open(card)}
        onAction={act}
        onAdd={(what) => setView({ kind: 'add', what })}
        onOpenDefaults={() => setView({ kind: 'defaults' })}
      />
    );
  }

  return (
    <div ref={rootRef} data-testid="ai-providers-settings" data-level={view.kind} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col">
      {body}
    </div>
  );
}

/** What «+» can add. */
export type AddWhat = 'key' | 'endpoint' | 'program';

/** «+ Chiave API», «+ Endpoint», «+ Programma»: the forms of what is not here yet. */
export function AddProviderForm({ what, state, onDone }: {
  what: AddWhat;
  state: Pick<ReturnType<typeof useProvidersState>, 'names' | 'agents' | 'refresh' | 'loadEndpoints' | 'setAgents'>;
  /** Closes the form; with the provider just added, when one was. */
  onDone: (added?: string) => void;
}) {
  const tr = useT();
  const { names, agents, refresh, loadEndpoints, setAgents } = state;
  const missingKeys = (Object.keys(API_PROVIDERS) as ApiProviderName[]).filter((name) => !names.has(name));
  const missingPrograms = agents.filter((agent) => !agent.installed && !names.has(agent.id));
  if (what === 'key') {
    if (missingKeys.length === 0) return <p className="text-compact text-app-text-secondary">{tr('ai.providers.add.keyNone')}</p>;
    return (
      <div className="space-y-3">
        <p className="text-mini text-app-text-secondary">{tr('ai.api.chat')}</p>
        {missingKeys.map((name) => <ApiKeyForm key={name} provider={name} replacing={false} onSaved={async () => { await refresh(name); onDone(name); }} />)}
        <p data-testid="api-billing-note" className="text-mini text-app-text-secondary">{tr('ai.api.billing')}</p>
      </div>
    );
  }
  if (what === 'endpoint') {
    return (
      <div className="space-y-3">
        <p className="text-mini text-app-text-secondary">{tr('ai.endpoints.hint')}</p>
        <EndpointForm onCancel={() => onDone()} onSaved={async () => { await loadEndpoints(); await refresh(); onDone(); }} />
      </div>
    );
  }
  if (missingPrograms.length === 0) return <p className="text-compact text-app-text-secondary">{tr('ai.providers.add.programNone')}</p>;
  return (
    <div className="space-y-3">
      <p className="text-mini text-app-text-secondary">{tr('ai.local.hint')}</p>
      {missingPrograms.map((agent) => <CliAgentRow key={agent.id} agent={agent} onChanged={setAgents} />)}
    </div>
  );
}

/** The same forms as a level of the selector, with the way back to the list. */
function AddLevel({ what, onBack, children }: { what: AddWhat; onBack: () => void; children: React.ReactNode }) {
  const tr = useT();
  const title = what === 'key' ? tr('ai.providers.add.keyTitle') : what === 'endpoint' ? tr('ai.endpoints.add') : tr('ai.local.title');
  return (
    <div data-testid={`providers-add-${what}-level`} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-app-border px-1 py-1">
        <LevelBack label={tr('ai.providers.backToList')} onBack={onBack} />
        <h2 className="min-w-0 flex-1 truncate px-1 text-compact font-semibold text-app-text">{title}</h2>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2">{children}</div>
    </div>
  );
}
