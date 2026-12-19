/**
 * The PC and the Hetzner server in the devices level: the row says the state,
 * the spend on the cap and the dot's colour; "switch off all" asks first and
 * only the confirmation runs it. The list is a function of its props, so it is
 * called and rendered with `renderToStaticMarkup` (no DOM here).
 *
 * @covers MACHINE-04
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { t } from '../../lib/i18n';
import type { HubMachine, HubMachineAction } from '../../lib/hubMachines';
import type { Machine } from '../../types';
import { nodesWithoutHubMachine } from '../../lib/hubMachines';
import { HubMachineList } from './HubMachineRows';
import { hubMachineDetail, hubMachineDot } from './hubMachineView';

const tr = (key: string, vars?: Record<string, string | number>) => t(key, 'it', vars);
const switchOff: HubMachineAction = { id: 'spegni', label: 'Spegni tutti', method: 'POST', url: '/api/hetzner/spegni', confirm: 'Cancellare il server acceso?' };
const pc: HubMachine = { id: 'pc', name: 'PC', local: false, on: false, state: 'dorme', level: 0, caption: 'si sveglia da sola con offload' };
const hzOn: HubMachine = { id: 'hetzner', name: 'Server Hetzner', local: false, on: true, kind: 'cloud', state: '1 acceso', level: 0,
  lines: ['cx43 acceso da 12 min · 0,03 €/h'], spend: { eur: 3.83, cap: 20, warn: 15, over: false }, actions: [switchOff] };
const hzOver: HubMachine = { ...hzOn, on: false, state: 'spento', level: 2, lines: ['Oltre il tetto: si torna su GitHub/PC'], spend: { eur: 20.4, cap: 20, warn: 15, over: true }, actions: [] };

const render = (over: Partial<Parameters<typeof HubMachineList>[0]> = {}) => {
  const calls: string[] = [];
  const props = { machines: [pc, hzOn], confirming: null, busy: false, error: null, tr, locale: 'en',
    onAsk: (k: string) => calls.push('ask ' + k), onCancel: () => calls.push('cancel'), onRun: (a: HubMachineAction) => calls.push('run ' + a.id), ...over };
  return { html: renderToStaticMarkup(<HubMachineList {...props} />), calls, props };
};

describe('HubMachineList', () => {
  test('one row per machine, with the state, the spend on the cap and the action', () => {
    const { html } = render();
    expect(html.match(/data-testid="hub-machine-row"/g)?.length).toBe(2);
    expect(html).toContain('3.83 € su 20 € questo mese · cx43 acceso da 12 min');
    expect(html).toContain('1 acceso');
    expect(html.match(/data-testid="hub-machine-action"/g)?.length).toBe(1);
    expect(html).not.toContain('hub-machine-confirm');
  });

  test('the first press only asks: the row becomes the hub sentence, red button and Cancel', () => {
    const { html } = render({ confirming: 'hetzner:spegni' });
    expect(html).toContain('Cancellare il server acceso?');
    expect(html).toContain('data-testid="hub-machine-confirm"');
    expect(html).toContain('data-testid="hub-machine-cancel"');
    expect(html.match(/data-testid="hub-machine-row"/g)?.length).toBe(2);
  });

  test('only the confirmation runs the action', () => {
    const { props, calls } = render({ confirming: 'hetzner:spegni' });
    const tree = HubMachineList(props) as unknown as { props: { children: unknown[] } };
    const rows = (tree.props.children[0] as { props: { children: unknown } }[]);
    const confirmRow = rows[1] as { props: { children: { props: { onClick: () => void; 'data-testid': string } }[] } };
    const confirm = confirmRow.props.children.find((c) => c?.props?.['data-testid'] === 'hub-machine-confirm');
    confirm!.props.onClick();
    expect(calls).toEqual(['run spegni']);
  });

  test('over the cap: red dot, red state, no switch-off when nothing is on', () => {
    expect(hubMachineDot(hzOver)).toContain('bg-red');
    const { html } = render({ machines: [hzOver] });
    expect(html).toContain('Oltre il tetto: si torna su GitHub/PC');
    expect(html).not.toContain('hub-machine-action');
  });

  test('the dot: grey off, green on, amber busy', () => {
    expect(hubMachineDot(pc)).toContain('muted');
    expect(hubMachineDot(hzOn)).toContain('emerald');
    expect(hubMachineDot({ ...hzOn, level: 1 })).toContain('amber');
  });

  test('a refused action says why', () => {
    expect(render({ error: 'hub answered 502' }).html).toContain('Non riuscito: hub answered 502');
    expect(hubMachineDetail(pc, tr, 'en')).toBe('si sveglia da sola con offload');
  });
});

describe('HubMachineList with the board nodes', () => {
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
    const { html } = render({ machines: hub, nodes, nodeKeys: ids });
    expect(html.match(/data-testid="hub-machine-row"/g)?.length).toBe(2);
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

describe('HubMachineList · an error arriving as JSON', () => {
  test('is said as one Italian sentence, never as JSON', () => {
    const { html } = render({ error: '{"error":{"code":"hub_down","detail":"Hub in riavvio"}}' });
    expect(html).toContain('Non riuscito: Hub in riavvio');
    expect(html).not.toContain('{');
    expect(html).not.toContain('&quot;');
  });
  test('JSON with no sentence falls back to the generic line', () => {
    const { html } = render({ error: '{"ok":false}' });
    expect(html).toContain('Qualcosa non ha funzionato');
    expect(html).not.toContain('&quot;');
  });
});
