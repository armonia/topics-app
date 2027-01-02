/**
 * «Paste a list» of the Access section: the preview, the one button, what stays
 * in the field.
 *
 * @covers CONN-07
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ConnectionsSection } from './ConnectionsSection';
import { connectionsApi, type ConnectionRow } from '../../lib/api';
import { ApiError } from '../../lib/apiBase';
import { installFakeWindow, uninstallFakeWindow } from '../../test/fakeWindow';
import { mount, type Harness } from '../../test/reactHarness';
import { readPastedList } from './connectionsPaste';

const real = { list: connectionsApi.list, requests: connectionsApi.requests, add: connectionsApi.add };
let sent: string[] = [];

const row = (name: string): ConnectionRow => ({
  id: name, name, kind: 'cli-token', usedBy: '', status: 'unknown',
  expiresAt: null, lastCheckAt: null, lastRenewAt: null, failedRounds: 0,
});
const item = (name: string) => ({ name, kind: 'cli-token', checkCommand: ['example', 'status'], renewCommand: ['example', 'login'] });

beforeAll(() => {
  installFakeWindow();
  // The kind dropdown of the single form asks how big the screen is.
  Object.assign(window, { innerWidth: 1440, innerHeight: 900, setTimeout, clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }) });
  Object.assign(document, { documentElement: { style: {} }, addEventListener: () => {}, removeEventListener: () => {} });
  Object.assign(globalThis, { getComputedStyle: () => ({ getPropertyValue: () => '' }) });
});
beforeEach(() => {
  sent = [];
  connectionsApi.list = async () => [row('Example mail')];
  connectionsApi.requests = async () => [];
  connectionsApi.add = async (body) => { sent.push(body.name); return row(body.name); };
});
afterAll(() => {
  Object.assign(connectionsApi, real);
  uninstallFakeWindow();
  delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
});

const settled = () => new Promise((done) => setTimeout(done, 0));
const byId = (h: Harness, id: string) => h.last().hosts.filter((n) => n.props['data-testid'] === id);
const field = (h: Harness) => byId(h, 'connection-paste-text')[0]!.props as { value: string; onChange: (e: unknown) => void };
const paste = (h: Harness, value: unknown) => field(h).onChange({ target: { value: typeof value === 'string' ? value : JSON.stringify(value) } });
const press = async (h: Harness) => {
  (byId(h, 'connection-paste-submit')[0]!.props as { onClick: (e: unknown) => void }).onClick({ preventDefault() {}, stopPropagation() {} });
  for (let i = 0; i < 6; i++) await settled();
};
const open = async () => { const h = mount(<ConnectionsSection />); await settled(); return h; };

describe('the pasted list of accesses', () => {
  const mixed = [item('Example cloud'), item('Example registry'), { ...item(''), name: undefined }, item('example MAIL')];

  test('names the entries and why some cannot go, then adds only the good ones', async () => {
    const h = await open();
    paste(h, mixed);
    expect(h.last().text).toContain('4 accessi nell\'elenco');
    expect(h.last().text).toContain('Voce 3: manca il nome');
    expect(h.last().text).toContain('example MAIL: c\'è già un accesso con questo nome');
    expect(h.last().text).toContain('Aggiungi 2 accessi');
    await press(h);
    expect(sent).toEqual(['Example cloud', 'Example registry']);
    expect(h.last().text).toContain('Aggiunti: 2. Non aggiunti: 2.');
    expect(JSON.parse(field(h).value)).toEqual(JSON.parse(JSON.stringify(mixed.slice(2))));
    h.unmount();
  });

  test('keeps a refused row and goes on with the next', async () => {
    connectionsApi.add = async (body) => {
      sent.push(body.name);
      if (body.name === 'One') throw new Error('boom');
      return row(body.name);
    };
    const h = await open();
    paste(h, [item('One'), item('Two')]);
    await press(h);
    expect(sent).toEqual(['One', 'Two']);
    expect(h.last().text).toContain('One: non si è salvato');
    expect(JSON.parse(field(h).value)).toEqual([item('One')]);
    h.unmount();
  });

  test('a missing signature ends the run and keeps everything', async () => {
    connectionsApi.add = async (body) => { sent.push(body.name); throw new ApiError(403, 'refused', { code: 'person_only' }); };
    const h = await open();
    paste(h, [item('One'), item('Two')]);
    await press(h);
    expect(sent).toEqual(['One']);
    expect(JSON.parse(field(h).value)).toEqual([item('One'), item('Two')]);
    expect(h.last().text).toContain('Two: Serve la tua firma');
    h.unmount();
  });

  test('on an empty registry the outcome survives the first row added', async () => {
    connectionsApi.list = async () => [];
    const h = await open();
    paste(h, [item('One')]);
    await press(h);
    expect(h.last().text).toContain('Aggiunti: 1. Non aggiunti: 0.');
    expect(byId(h, 'connection-row')).toHaveLength(1);
    h.unmount();
  });

  test('an unreadable text says so and adds nothing', async () => {
    const h = await open();
    paste(h, '[{"name": ');
    expect(h.last().text).toContain('Non riesco a leggere l\'elenco');
    expect((byId(h, 'connection-paste-submit')[0]!.props as { disabled?: boolean }).disabled).toBe(true);
    expect(sent).toEqual([]);
    h.unmount();
  });

  test('each entry says what is missing, and a name twice in the list goes once', () => {
    const entries = readPastedList(JSON.stringify([
      'text', { ...item('a'), checkCommand: 'a b' }, { ...item('b'), renewCommand: [] }, { ...item('c'), kind: 'browser' },
      { ...item('d'), kind: 'browser-session' }, item('e'), item('E'),
    ]), [])!;
    expect(entries.map((e) => e.problem)).toEqual(['entry', 'check', 'renew', 'kind', 'site', null, 'duplicate']);
    expect(readPastedList('{}', [])).toBeNull();
  });
});
