/**
 * THE HUB'S MACHINES AMONG THE DEVICES: the PC and the Hetzner server, under
 * "this computer" (see `lib/hubMachines.ts` for why they come from the hub).
 *
 * Split in two like `BrowserStoreReapRows`: `HubMachineRows` reads the hub and
 * holds the confirmation, `HubMachineList` is a function of its props with no
 * hooks, so a test can call it and read the tree.
 *
 * A MACHINE ACTION IS ASKED TWICE. "Switch off all" deletes servers (a job in
 * flight on them dies), so the first press only turns the row into the hub's
 * own sentence with a red button and Cancel, the same shape as revoking a
 * device. Cancel takes the focus.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Cloud, Monitor, Power } from 'lucide-react';
import { hubMachineDetail, hubMachineDot, type Tr } from './hubMachineView';
import type { Machine } from '../../types';
import { pairHubMachines, readHubMachines, runHubMachineAction, type HubMachine, type HubMachineAction, type NodeKeys } from '../../lib/hubMachines';
import { useActiveLocale, useT } from '../../hooks/useT';
import { errorSentence } from '../../lib/errorSentence';

const ROW = 'flex items-center gap-2 px-3 py-1 text-mini coarse:min-h-11 coarse:text-compact';
const NO_NODE_KEYS: ReadonlyMap<string, NodeKeys> = new Map();
const TEXT_BUTTON = 'flex-shrink-0 rounded px-1.5 py-0.5 text-mini coarse:min-h-11 coarse:px-3';

export function HubMachineList({ machines, confirming, busy, error, onAsk, onCancel, onRun, tr, locale, cancelRef, nodes = [], nodeKeys = NO_NODE_KEYS }: {
  machines: HubMachine[];
  /** `<machine id>:<action id>` being confirmed, or null. */
  confirming: string | null;
  busy: boolean;
  error: string | null;
  onAsk: (key: string) => void;
  onCancel: () => void;
  onRun: (action: HubMachineAction) => void;
  tr: Tr;
  locale: string;
  cancelRef?: React.Ref<HTMLButtonElement>;
  /** The board's paired nodes: one that is this machine lands on its row. */
  nodes?: readonly Machine[];
  /** What each node says about itself (overview), the keys the pairing runs on. */
  nodeKeys?: ReadonlyMap<string, NodeKeys>;
}) {
  const pairs = pairHubMachines(machines, nodes, nodeKeys);
  return (
    <>
      {machines.map((m) => {
        const asked = (m.actions ?? []).find((a) => confirming === `${m.id}:${a.id}`);
        if (asked) {
          return (
            <div key={m.id} data-testid="hub-machine-row" data-machine={m.id} data-confirming="true" className={ROW}>
              <span data-testid="hub-machine-confirm-text" className="min-w-0 flex-1 leading-snug text-app-text">{asked.confirm || asked.label}</span>
              <button
                type="button"
                disabled={busy}
                data-testid="hub-machine-confirm"
                onClick={() => onRun(asked)}
                className={`${TEXT_BUTTON} text-red-700 hover:bg-red-600/10 disabled:opacity-50 dark:text-red-400`}
              >
                {asked.label}
              </button>
              <button
                ref={cancelRef}
                type="button"
                data-testid="hub-machine-cancel"
                onClick={onCancel}
                className={`${TEXT_BUTTON} text-app-text-secondary hover:bg-app-hover`}
              >
                {tr('devices.cancelLabel')}
              </button>
            </div>
          );
        }
        const Icon = m.kind === 'cloud' ? Cloud : Monitor;
        const node = pairs.get(m.id);
        const detail = [hubMachineDetail(m, tr, locale), node?.slots ? tr('devices.nodeSlots', { n: node.slots }) : ''].filter(Boolean).join(' · ');
        return (
          <div key={m.id} data-testid="hub-machine-row" data-machine={m.id} data-on={String(m.on ?? true)} data-level={m.level} data-node={node?.id} className={ROW}>
            <Icon size={12} className="flex-shrink-0 text-app-text-muted" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-app-text">{m.name}</span>
              {detail && <span data-testid="hub-machine-detail" className="block truncate text-mini text-app-text-muted" title={(m.lines ?? []).join('\n') || undefined}>{detail}</span>}
            </span>
            <span data-testid="hub-machine-state" className={`flex-shrink-0 ${m.level >= 2 ? 'text-red-700 dark:text-red-400' : 'text-app-text-muted'}`}>{m.state}</span>
            <span className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${hubMachineDot(m)}`} />
            {(m.actions ?? []).map((a) => (
              <button
                key={a.id}
                type="button"
                data-testid="hub-machine-action"
                data-action={a.id}
                aria-label={`${a.label} · ${m.name}`}
                title={a.label}
                onClick={() => onAsk(`${m.id}:${a.id}`)}
                className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-app-text-tertiary hover:bg-app-hover hover:text-red-600 coarse:h-11 coarse:w-11"
              >
                <Power size={12} />
              </button>
            ))}
          </div>
        );
      })}
      {error && (
        <p data-testid="hub-machine-error" role="alert" className="px-3 py-1 text-mini leading-snug text-red-700 dark:text-red-400">
          {tr('devices.hubActionFailed', { why: errorSentence(error, tr) })}
        </p>
      )}
    </>
  );
}

/** Reads the hub on mount (the level mounts when it opens) and after an action. */
export function HubMachineRows({ nodes, nodeKeys, onMachines }: { nodes?: readonly Machine[]; nodeKeys?: ReadonlyMap<string, NodeKeys>; onMachines?: (list: HubMachine[]) => void }) {
  const tr = useT();
  const locale = useActiveLocale();
  const [machines, setMachines] = useState<HubMachine[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const read = useCallback(() => readHubMachines().then(setMachines), []);
  useEffect(() => {
    let alive = true;
    void readHubMachines().then((list) => { if (alive) setMachines(list); });
    return () => { alive = false; };
  }, []);
  useEffect(() => { onMachines?.(machines ?? []); }, [machines, onMachines]);
  useEffect(() => { if (confirming) cancelRef.current?.focus(); }, [confirming]);

  const run = useCallback(async (action: HubMachineAction) => {
    setBusy(true);
    const refused = await runHubMachineAction(action);
    setBusy(false);
    setError(refused);
    setConfirming(null);
    await read();
  }, [read]);

  if (!machines || machines.length === 0) return null;
  return (
    <HubMachineList
      machines={machines}
      confirming={confirming}
      busy={busy}
      error={error}
      onAsk={(k) => { setError(null); setConfirming(k); }}
      onCancel={() => setConfirming(null)}
      onRun={(a) => void run(a)}
      tr={tr}
      locale={locale}
      cancelRef={cancelRef}
      nodes={nodes}
      nodeKeys={nodeKeys}
    />
  );
}
