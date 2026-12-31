/**
 * The PC and the Hetzner server on the Devices page: the line says the state,
 * the share of the spending cap and the dot's colour; "switch off all" asks
 * first and only the confirmation runs it.
 *
 * @covers MACHINE-04
 */
import { describe, expect, test } from 'bun:test';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addCatalogue, t } from '../../../lib/i18n';
import DEVICES_IT from '../../../lib/i18n-settings-devices-it';
import type { useHubMachines } from '../../../hooks/useHubMachines';
import { nodesWithoutHubMachine, pairHubMachines, type HubMachine, type HubMachineAction } from '../../../lib/hubMachines';
import type { Machine } from '../../../types';
import { hubMachineDetail, hubMachineDot } from '../../Sidebar/hubMachineView';
import { HubLine } from './MachineLines';

addCatalogue('it', DEVICES_IT);

const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);
const switchOff: HubMachineAction = { id: 'spegni', label: 'Spegni tutti', method: 'POST', url: '/api/hetzner/spegni', confirm: 'Cancellare il server acceso?' };
const pc: HubMachine = { id: 'pc', name: 'PC', local: false, on: false, state: 'dorme', level: 0, caption: 'si sveglia da sola con offload' };
const hzOn: HubMachine = { id: 'hetzner', name: 'Server Hetzner', local: false, on: true, kind: 'cloud', state: '1 acceso', level: 0,
  lines: ['cx43 acceso da 12 min'], spend: { eur: 3.83, cap: 20, warn: 15, over: false }, actions: [switchOff] };
const hzOver: HubMachine = { ...hzOn, on: false, state: 'spento', level: 2, lines: ['Oltre il tetto: si torna su GitHub/PC'], spend: { eur: 20.4, cap: 20, warn: 15, over: true }, actions: [] };

function line(machine: HubMachine, { confirming = null, node }: { confirming?: string | null; node?: Machine } = {}) {
  const calls: string[] = [];
  const hub = {
    machines: [machine], confirming, busy: false, error: null,
    ask: (k: string) => { calls.push(`ask ${k}`); }, cancel: () => { calls.push('cancel'); }, run: async (a: HubMachineAction) => { calls.push(`run ${a.id}`); },
  } as unknown as ReturnType<typeof useHubMachines>;
  const props = { machine, node, hub, health: null, tr } as unknown as Parameters<typeof HubLine>[0];
  return { html: renderToStaticMarkup(<HubLine {...props} />), calls, props };
}

describe('HubLine', () => {
  test('the state, the share of the cap and the action', () => {
    const { html } = line(hzOn);
    expect(html).toContain('data-testid="hub-machine-row"');
    expect(html).toContain('19%');
    expect(html).toContain('cx43 acceso da 12 min');
    expect(html).toContain('1 acceso');
    expect(html.match(/data-testid="hub-machine-action"/g)?.length).toBe(1);
    expect(html).not.toContain('hub-machine-confirm');
  });

  test('money is said as a share: the hub\'s own line that names a sum is left out', () => {
    expect(line({ ...hzOn, lines: ['cx43 acceso da 12 min · 0,03 €/h'] }).html).not.toMatch(/[€$]/);
  });

  test('the first press only asks: the row becomes the hub sentence, red button and Cancel', () => {
    const { html } = line(hzOn, { confirming: 'hetzner:spegni' });
    expect(html).toContain('Cancellare il server acceso?');
    expect(html).toContain('data-testid="hub-machine-confirm"');
    expect(html).toContain('data-testid="hub-machine-cancel"');
    expect(html).toContain('data-testid="hub-machine-row"');
  });

  test('only the confirmation runs the action', () => {
    const { props, calls } = line(hzOn, { confirming: 'hetzner:spegni' });
    const row = HubLine(props) as ReactElement<{ children: ReactElement<{ testId?: string; onClick: () => void }>[] }>;
    row.props.children.find((c) => c.props.testId === 'hub-machine-confirm')!.props.onClick();
    expect(calls).toEqual(['run spegni']);
  });

  test('over the cap: red dot, the hub\'s reason, no switch-off when nothing is on', () => {
    expect(hubMachineDot(hzOver)).toContain('bg-red');
    const { html } = line(hzOver);
    expect(html).toContain('Oltre il tetto: si torna su GitHub/PC');
    expect(html).not.toContain('hub-machine-action');
  });

  test('the dot: grey off, green on, amber busy', () => {
    expect(hubMachineDot(pc)).toContain('muted');
    expect(hubMachineDot(hzOn)).toContain('emerald');
    expect(hubMachineDot({ ...hzOn, level: 1 })).toContain('amber');
  });

  test('a machine with no line of its own says its caption', () => {
    expect(hubMachineDetail(pc)).toBe('si sveglia da sola con offload');
  });
});

describe('HubLine with the board nodes', () => {
  // Real shape: a paired node's stored hostname is its tunnel host, never the machine's own.
  const node = (id: string, name: string, port: number, slots: number | null = 2) => ({ id, name, hostname: `127.0.0.1:${port}`, slots }) as unknown as Machine;
  const hzServers = [{ id: 175571194, name: 'topics-permanent-node', type: 'cx43', since: 0, eurHour: 0.03, ci: false }];
  const hub = [pc, { ...hzOn, servers: hzServers }];
  const nodes = [node('n1', 'Cloud node 1', 3401), node('n2', 'Desktop', 3393)];
  const ids = new Map([
    ['n1', { serverId: '175571194', hostname: 'topics-permanent-node', provider: true }],
    ['n2', { serverId: null, hostname: 'pc', provider: false }],
  ]);

  test('the same computer is one row, not a hub row plus a node row', () => {
    const paired = pairHubMachines(hub, nodes, ids).get('hetzner');
    const { html } = line(hub[1], { node: paired });
    expect(html).toContain('data-node="n1"');
    expect(html).toContain('2 posti');
    expect(nodesWithoutHubMachine(hub, nodes, ids)).toEqual([]);
  });

  test('without the correction the tunnel hostnames match nothing: both nodes keep a row', () => {
    expect(nodesWithoutHubMachine(hub, nodes, new Map()).length).toBe(2);
  });

  test('two distinct machines stay two rows', () => {
    const other = node('n3', 'Other', 3500);
    const rows = nodesWithoutHubMachine(hub, [...nodes, other], new Map([...ids, ['n3', { serverId: '999', hostname: 'elsewhere', provider: true }]]));
    expect(rows).toEqual([other]);
  });

  test('a cloud row with no server (hub without a Hetzner read) still takes the one provider node', () => {
    const bare = [pc, { ...hzOn, servers: [] }];
    expect(nodesWithoutHubMachine(bare, nodes, new Map([...ids, ['n1', { serverId: null, hostname: 'x', provider: true }]]))).toEqual([]);
    expect(nodesWithoutHubMachine(bare, nodes, new Map([...ids, ['n2', { serverId: null, hostname: 'x', provider: true }]])).length).toBe(2);
  });
});
