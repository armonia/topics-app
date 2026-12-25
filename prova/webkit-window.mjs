// The column in a WKWebView WITH a window (headless WebKit does not paint backdrop-filter). Run from the worktree root:
//   swiftc <dir>/webview.swift -o /private/tmp/bars-webview && ~/bin/mac-libero && node <this file> <bundleDir>
// webview.swift takes no focus, stays behind and closes as soon as the Mac is used.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const bundle = resolve(process.argv[2]);
const PORT = 13477;
const BASE = `http://localhost:${PORT}`;
const ROOT = resolve('.');
const OUT = join(process.env.HOME, '.topics', 'media', 'ux-1223', 'barre-arrotondate', 'webkit');
const PROJECTS_DIR = '/private/tmp/bars-shot-projects';
mkdirSync(OUT, { recursive: true });

const bunEval = (code, args = [], extra = {}) => execFileSync('bun', ['-e', code, ...args], { cwd: ROOT, env: { ...process.env, ...extra } }).toString().trim().split('\n').pop();
const env = JSON.parse(bunEval("import {testServerEnv} from './tests/e2e/helpers/test-server'; console.log(JSON.stringify(testServerEnv()))", [], { E2E_PORT: String(PORT) }));
const projectPanesKey = (path) => bunEval("import {projectPanesKey} from './shared/project-keys'; console.log(projectPanesKey(process.argv[1]))", [path]);

rmSync(env.DATA_DIR, { recursive: true, force: true });
rmSync(PROJECTS_DIR, { recursive: true, force: true });
const server = spawn('bash', ['scripts/start-test-server.sh'], { cwd: ROOT, env: { ...process.env, ...env, TOPICS_PUBLIC_DIR: bundle }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
const serverLog = [];
server.stdout.on('data', (d) => serverLog.push(String(d)));
server.stderr.on('data', (d) => serverLog.push(String(d)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let headers = { 'content-type': 'application/json' };
async function api(method, path, body) {
  const res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  return res.json().catch(() => ({}));
}

const PROJECTS = {
  'sito-armonia': ['Rifinire la pagina iniziale', 'Modulo contatti', 'Prezzi in pagina', 'Foto del gruppo'],
  'gestionale-magazzino': ['Giacenze che non tornano', 'Stampa delle etichette', 'Ordini ai fornitori'],
  'app-prenotazioni': ['Calendario delle sale', 'Promemoria ai clienti'],
};
const LOOSE = ['Lista della spesa', 'Preventivo per lo studio Verdi', 'Viaggio a Bologna', 'Idee per il blog', 'Fatture di dicembre', 'Regali di Natale'];
const OPEN_LOOSE = LOOSE.slice(0, 4);

async function main() {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + '/')).status < 500) break; } catch {}
    if (i > 240) throw new Error('server not up\n' + serverLog.slice(-30).join(''));
    await sleep(500);
  }
  try {
    const token = JSON.parse(readFileSync(join(env.TOPICS_HOME, 'daemon-state.json'), 'utf8')).token;
    headers = { ...headers, 'x-daemon-token': token };
  } catch {}
  const ids = {};
  const paths = {};
  for (const [name, chats] of Object.entries(PROJECTS)) {
    paths[name] = join(PROJECTS_DIR, name);
    mkdirSync(paths[name], { recursive: true });
    writeFileSync(join(paths[name], 'package.json'), JSON.stringify({ name }));
    for (const c of chats) { ids[c] = (await api('POST', '/api/topics', { name: c, projectPath: paths[name] })).id; await sleep(1100); }
  }
  for (const c of LOOSE) { ids[c] = (await api('POST', '/api/topics', { name: c })).id; await sleep(1100); }

  const openedAt = Date.now();
  const projectIds = Object.values(paths).map((p) => `project:${encodeURIComponent(p)}`);
  const paneIds = [...OPEN_LOOSE.map((c) => ids[c]), ...projectIds];
  const panes = Object.fromEntries(paneIds.map((id) => {
    if (id.startsWith('project:')) {
      const path = decodeURIComponent(id.slice(8));
      return [id, { id, type: 'project', title: path.split('/').pop(), projectPath: path, openedAt }];
    }
    return [id, { id, type: 'chat', title: '', topicId: id, openedAt }];
  }));
  const seed = async () => {
    // A virgin machine opens the welcome over the column: say it has been seen.
    await api('PUT', '/api/app-settings', { firstRunDoneAt: new Date().toISOString() });
    const cur = await api('GET', '/api/ui-state/pane-store-v2').catch(() => ({}));
    await api('PUT', '/api/ui-state/panels', { openPanels: paneIds });
    await api('PUT', '/api/ui-state/pane-store-v2', { panes, groups: { 'group:default': { id: 'group:default', paneIds, splitRatio: 1, splitAxis: 'horizontal' } }, projects: {}, groupOrder: ['group:default'], closedStack: [], lastSeq: (cur?.value?.lastSeq ?? 0) + 100 });
    for (const [name, chats] of Object.entries(PROJECTS)) {
      await api('PUT', `/api/ui-state/${projectPanesKey(paths[name])}`, { nonChatPanes: [], openChatTopicIds: chats.slice(0, 2).map((c) => ids[c]) });
    }
    await api('PUT', '/api/ui-state/sidebar-state', { viewMode: 'timeline', showArchived: false, expandedNodes: [], pinnedItems: [], pinnedLayout: [] });
  };

  const bin = '/private/tmp/bars-webview';
  for (const theme of ['light', 'dark']) {
    await seed();
    // Async spawn: the test server pipes must keep draining while the window is up.
    const code = await new Promise((done) => spawn(bin, [BASE + '/?windowChrome=mac', theme, OUT], { stdio: 'inherit' }).on('exit', done));
    if (code !== 0) throw new Error(`window ${theme} exit ${code}`);
  }
  console.log('OK', OUT);
}

try {
  await main();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch {}
  console.log('server stopped, pid', server.pid);
}
