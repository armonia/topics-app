// "Riporta" in the real app, filmed on a Mac of GitHub. Everything on screen is invented.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, copyFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

if (!process.env.GITHUB_ACTIONS) { console.error('only on a Mac of GitHub'); process.exit(75); }
const OUT = process.env.FILM_OUT;
const APP = process.env.FILM_APP;
const TOOL = process.env.FILM_TOOL;
const PAGES = resolve(process.env.FILM_PAGES);
const BASE = 'http://127.0.0.1:3333';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tool = (...a) => execFileSync(TOOL, a.map(String)).toString().trim();
const say = (...x) => console.log(new Date().toISOString().slice(11, 23), ...x);
const quiet = (cmd, args) => { try { return execFileSync(cmd, args, { timeout: 20000 }).toString().trim(); } catch (e) { return `failed: ${String(e.stderr ?? e).slice(0, 200)}`; } };

// The pages of the app, with the driver in them.
copyFileSync('film/driver.js', join(PAGES, 'film-driver.js'));
const index = join(PAGES, 'index.html');
const early = join(PAGES, 'film-motion.js');
writeFileSync(index, readFileSync(index, 'utf8').replace('<head>', '<head><script src="/film-motion.js"></script>').replace('</body>', '<script src="/film-driver.js" defer></script></body>'));

const waiting = { main: [], torn: [] };
const jobs = { main: [], torn: [] };
const answers = new Map();
let seq = 0;
createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/next') {
    const who = url.searchParams.get('who');
    const job = jobs[who].shift();
    if (job) { res.end(JSON.stringify(job)); return; }
    const give = (j) => { clearTimeout(timer); res.end(JSON.stringify(j)); };
    const timer = setTimeout(() => { waiting[who] = waiting[who].filter((w) => w !== give); res.end('{}'); }, 800);
    req.on('close', () => { waiting[who] = waiting[who].filter((w) => w !== give); });
    waiting[who].push(give);
    return;
  }
  let body = '';
  for await (const c of req) body += c;
  const { id, out } = JSON.parse(body);
  answers.get(id)?.(out);
  res.end('ok');
}).listen(4999, '127.0.0.1');
function run(who, code, limit = 40000) {
  const id = ++seq;
  return new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error(`${who} does not answer: ${code.slice(0, 80)}`)), limit);
    answers.set(id, (out) => { clearTimeout(t); ok(out); });
    const give = waiting[who].shift();
    if (give) give({ id, code }); else jobs[who].push({ id, code });
  });
}

// The server, on its own port, with invented chats.
const env = JSON.parse(execFileSync('bun', ['-e', "import {testServerEnv} from './tests/e2e/helpers/test-server'; console.log(JSON.stringify(testServerEnv()))"], { env: { ...process.env, E2E_PORT: '3333' } }).toString().trim().split('\n').pop());
const log = [];
const server = spawn('bash', ['scripts/start-test-server.sh'], { env: { ...process.env, ...env, TOPICS_PUBLIC_DIR: PAGES }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [server.stdout, server.stderr]) s.on('data', (d) => log.push(String(d)));
const headers = { 'content-type': 'application/json' };
async function api(method, path, body) {
  const res = await fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json().catch(() => ({}));
}
const FLYING = 'Finestra che torna al suo posto';
const BEHIND = 'Icone del menu in alto';
const LOOSE = [FLYING, BEHIND, 'Ordine delle cartelle', 'Prezzi in pagina', 'Idee per il blog'];
const PROJECTS = { 'sito-vetrina': ['Rifinire la landing', 'Modulo contatti'], 'gestionale-magazzino': ['Giacenze che non tornano', 'Stampa delle etichette'] };
const TALK = {
  [FLYING]: [
    ['user', 'Quando riporto una finestra nella principale voglio vedere dove va a finire.'],
    ['assistant', 'La finestra si rimpicciolisce e vola verso la sua scheda. La chat è già lì davanti mentre arriva, quindi puoi continuare a scrivere subito.\n\nTre cose da tenere ferme:\n\n1. **Nessuna attesa**: la scheda torna prima del volo.\n2. **Stesso posto**: la riga nella colonna resta dov\'era.\n3. **Movimento ridotto**: se il sistema lo chiede, niente volo.'],
    ['user', 'E se nella finestra ci sono altre schede?'],
    ['assistant', 'Torna solo quella che hai davanti. La finestra resta aperta con le altre, e il volo si vede lo stesso.'],
  ],
  'Ordine delle cartelle': [
    ['user', 'Metti le cartelle in ordine di ultimo uso.'],
    ['assistant', 'Fatto: in cima quella che hai aperto per ultima. Le cartelle fissate restano dove le hai messe.'],
  ],
  'Prezzi in pagina': [
    ['user', 'I prezzi si leggono male sul telefono.'],
    ['assistant', 'Li ho portati a 18 px e messi su una riga sola, col bottone sotto. Sul telefono ora ci stanno due piani senza scorrere.'],
  ],
  [BEHIND]: [
    ['user', 'Le icone in alto sono di due misure diverse, le allineiamo?'],
    ['assistant', 'Sì: tutte a 16 px dentro un tasto da 34, con lo stesso spazio fra una e l\'altra. Ho corretto le tre che uscivano dalla fila.'],
  ],
};
const ids = {};
const paths = {};
async function seed() {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + '/api/system/presence')).status < 500) break; } catch { /* not up yet */ }
    if (i > 240) throw new Error('server not up\n' + log.slice(-30).join(''));
    await sleep(500);
  }
  try { headers['x-daemon-token'] = JSON.parse(readFileSync(join(env.TOPICS_HOME, 'daemon-state.json'), 'utf8')).token; } catch { say('no daemon token'); }
  for (const [name, chats] of Object.entries(PROJECTS)) {
    paths[name] = join('/tmp/film-projects', name);
    mkdirSync(paths[name], { recursive: true });
    writeFileSync(join(paths[name], 'package.json'), JSON.stringify({ name }));
    for (const c of chats) ids[c] = (await api('POST', '/api/topics', { name: c, projectPath: paths[name] })).id;
  }
  const keys = {};
  for (const c of LOOSE) { const t = await api('POST', '/api/topics', { name: c }); ids[c] = t.id; keys[c] = t.sessionKey; }
  say('session key', keys[FLYING]);
  for (const [name, lines] of Object.entries(TALK)) {
    let parent = null;
    for (const [i, [role, content]] of lines.entries()) {
      const id = `film-${ids[name]}-${i}`;
      await api('POST', '/api/test/seed-message', { role, content, sessionKey: keys[name], id, parentId: parent, sortOrder: 1000 + i, timestamp: new Date(Date.now() - (lines.length - i) * 60000).toISOString() });
      parent = id;
    }
  }
  await api('PUT', '/api/app-settings', { firstRunDoneAt: new Date().toISOString() }).catch((e) => say('first run:', e.message));
}
async function layout() {
  const now = Date.now();
  const paneIds = [...LOOSE.map((c) => ids[c]), ...Object.values(paths).map((p) => `project:${encodeURIComponent(p)}`)];
  const panes = Object.fromEntries(paneIds.map((id) => (id.startsWith('project:')
    ? [id, { id, type: 'project', title: '', projectPath: decodeURIComponent(id.slice(8)), openedAt: now }]
    : [id, { id, type: 'chat', title: '', topicId: id, openedAt: now }])));
  const cur = await api('GET', '/api/ui-state/pane-store-v2').catch(() => ({}));
  await api('PUT', '/api/ui-state/pane-store-v2', { panes, groups: { 'group:default': { id: 'group:default', paneIds, splitRatio: 1, splitAxis: 'horizontal' } }, projects: {}, groupOrder: ['group:default'], closedStack: [], lastSeq: (cur?.value?.lastSeq ?? cur?.lastSeq ?? 0) + 1000 });
}

// These machines start with less motion asked. The real setting first; if the system
// does not let it be written, the page alone is told, and the log says so.
function askMotion(reduced) {
  const v = String(reduced);
  const wrote = [quiet('defaults', ['write', 'com.apple.universalaccess', 'reduceMotion', '-bool', v]), quiet('defaults', ['write', 'com.apple.Accessibility', 'ReduceMotionEnabled', '-int', reduced ? '1' : '0'])];
  quiet('killall', ['cfprefsd']);
  const system = tool('motion') === 'reduced';
  say('less motion wanted', reduced, '| the system says', system, '|', wrote.join(' / '));
  writeFileSync(early, system === reduced ? '' : `{ const was = window.matchMedia.bind(window); window.matchMedia = (q) => { const m = was(q); if (q.includes('prefers-reduced-motion')) Object.defineProperty(m, 'matches', { get: () => ${reduced} }); return m; }; }`);
  if (system !== reduced) say('TOLD TO THE PAGE ONLY');
}

// The app.
const stretch = spawn(TOOL, ['mode', '1500'], { stdio: ['ignore', 'inherit', 'inherit'] });
await sleep(4000);
const [W, H, SCALE, HZ] = tool('screen').split(' ').map(Number);
say('screen', W, H, 'scale', SCALE, 'hz', HZ, '|', tool('access'));
const config = join(homedir(), 'Library/Application Support/io.armonia.topics.tauri');
// Never under the app's own least width: below 768 it draws the phone's layout.
const MAIN = { w: Math.max(860, Math.min(1180, Math.round(W * 0.72))), h: Math.min(760, Math.round(H * 0.74)), lx: 24, ly: 48 };
const TORN = { w: Math.min(820, Math.round(W * 0.5)), h: Math.min(600, Math.round(H * 0.6)) };
TORN.x = W - TORN.w - 30;
TORN.y = H - TORN.h - 40;
let app = null;
async function openApp() {
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'topics-win-size.json'), JSON.stringify(MAIN));
  const spaces = join(config, 'topics-space-windows.json');
  if (existsSync(spaces)) unlinkSync(spaces);
  jobs.main.length = 0;
  jobs.torn.length = 0;
  app = spawn(APP, [], { env: { ...process.env, TOPICS_HOME: env.TOPICS_HOME, TOPICS_PUBLIC_DIR: PAGES }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [app.stdout, app.stderr]) s.on('data', (d) => log.push('[app] ' + d));
  await run('main', 'return 1', 90000);
  for (let i = 0; i < 60; i++) {
    if (await run('main', `return document.querySelectorAll('[data-row-name]').length > 4`)) break;
    await sleep(500);
  }
  await sleep(1500);
}
async function closeApp() {
  app?.kill('SIGKILL');
  await sleep(1500);
}
const record = (name, seconds) => {
  const file = join(OUT, `${name}.mov`);
  const p = spawn('screencapture', ['-v', '-C', '-x', `-V${seconds}`, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  return new Promise((ok) => p.on('exit', (code) => { say('film', name, 'exit', code, existsSync(file) ? statSync(file).size : 'missing', err.trim()); ok(); }));
};
// When the panel with the picture of the window was on the screen.
const watch = (seconds) => new Promise((ok) => { let out = ''; const p = spawn(TOOL, ['watch', String(seconds)]); p.stdout.on('data', (d) => { out += d; }); p.on('exit', () => ok(out.trim())); });
const shot = (name) => quiet('screencapture', ['-x', join(OUT, `${name}.png`)]);
const ours = () => tool('windows').split('\n').filter((l) => /^(topics|app) /i.test(l)).join('\n');

async function scene(name, { tabs = 1, theme = 'light', flight = true, quiet: still = false }) {
  say('──', name);
  askMotion(!flight);
  await layout();
  await api('PUT', '/api/ui-state/theme', theme);
  await openApp();
  say('page', JSON.stringify(await run('main', `return { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, dark: document.documentElement.classList.contains('dark'), at: location.href, w: innerWidth, h: innerHeight }`)));
  const move = [FLYING, 'Ordine delle cartelle', 'Prezzi in pagina'].slice(0, tabs).map((c) => ids[c]);
  const open = (c) => run('main', `window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId: '${ids[c]}', mode: 'permanent' } }))`);
  await open(FLYING);
  await sleep(1200);
  await run('main', `window.dispatchEvent(new CustomEvent('topics:tear-off', { detail: { paneIds: ${JSON.stringify(move)}, at: { x: ${TORN.x}, y: ${TORN.y}, width: ${TORN.w}, height: ${TORN.h} } }, cancelable: true }))`);
  await run('torn', 'return 1', 60000);
  await open(BEHIND);
  await sleep(2500);
  if (tabs > 1) {
    // Every tab has been looked at, as in a window somebody works in.
    for (const id of move.slice(1)) {
      await run('torn', `window.dispatchEvent(new CustomEvent('topics:show-pane', { detail: { paneId: '${id}', adopt: false } }))`);
      await sleep(1800);
    }
    await run('torn', `window.dispatchEvent(new CustomEvent('topics:show-pane', { detail: { paneId: '${ids[FLYING]}', adopt: false } }))`);
    await sleep(1500);
  }
  shot(`${name}-ready`);
  const button = await run('torn', `const b = document.querySelector('[data-testid="window-reattach"]'); if (!b) return { error: document.body.innerText.slice(0, 300) }; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: innerWidth, h: innerHeight }`);
  say('button', JSON.stringify(button), '\n' + ours());
  if (button.error) throw new Error(`no button: ${button.error}`);
  const at = ours().split('\n').map((l) => l.split(' ').slice(-4).map(Number)).find(([, , w, h]) => w === TORN.w && Math.abs(h - TORN.h) < 40) ?? [TORN.x, TORN.y];
  const px = at[0] + button.x;
  const py = at[1] + button.y;
  tool('move', px - 160, py + 170, 0.2);
  const film = still ? sleep(10000) : record(name, 12);
  await sleep(7000);
  for (const who of ['main', 'torn']) {
    await run(who, `
      const out = (window.__probe = []); const start = performance.now(); let last = '';
      const look = () => {
        const rows = [...document.querySelectorAll('[data-testid="chat-skeleton"]')].filter((e) => e.getBoundingClientRect().width > 0);
        const sk = rows.some((e) => getComputedStyle(e).visibility !== 'hidden');
        const list = [...document.querySelectorAll('[data-testid="chat-message-list"]')].find((e) => e.getBoundingClientRect().width > 0);
        const tab = document.querySelector('[data-pane-id][data-focused="true"]');
        const now = [sk ? 'GREY SEEN' : rows.length ? 'clean' : 'text', list ? list.scrollHeight + '/' + Math.round(list.scrollTop) + ' rows ' + list.querySelectorAll('[data-item-index]').length : 'no list', document.querySelector('[data-testid="grid-welcome"]') ? 'WELCOME' : '', tab?.dataset.paneId.slice(0, 4) ?? 'none'].join(' ');
        out.frames = (out.frames ?? 0) + 1;
        if (now !== last) out.push(Date.now() + ' #' + out.frames + ' ' + now);
        last = now;
        if (performance.now() - start < 6000) requestAnimationFrame(look);
      };
      look();`);
  }
  const seen = watch(5);
  const pressed = Number(tool('click', px, py, 0.5));
  await film;
  shot(`${name}-after`);
  const front = await run('main', `return [...document.querySelectorAll('[data-pane-id][data-focused="true"]')].map((e) => e.dataset.paneId)`);
  for (const who of ['main', 'torn']) {
    const probe = await run(who, `return { frames: window.__probe.frames, log: [...window.__probe] }`, 4000).catch(() => null);
    say(who, 'drew', probe?.frames, 'frames in 6 s\n' + (probe?.log ?? ['closed']).map((l) => l.replace(/^\d+/, (t) => `${Number(t) - pressed}`)).join('\n'));
  }
  say('shell', quiet('tail', ['-2', join(homedir(), 'Library/Logs/topics-window.log')]));
  const [first, last] = (await seen).split(' ').map(Number);
  const flew = first > 0;
  say('picture on screen', flew ? `from ${first - pressed} to ${last - pressed} ms after the click` : 'never', '| in front', front.includes(ids[FLYING]), '\n' + ours());
  await closeApp();
  if (!front.includes(ids[FLYING])) throw new Error('the chat is not in front');
  if (flight !== flew) throw new Error(`flight ${flew}, expected ${flight}`);
}

async function quickLook() {
  say('── Quick Look');
  const dir = '/tmp/Consegne';
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(OUT, 'one-light-ready.png'), join(dir, 'Bozza della pagina.png'));
  say('finder', quiet('osascript', ['-e', `tell application "Finder"
    activate
    set w to make new Finder window to (POSIX file "${dir}" as alias)
    set current view of w to icon view
    set bounds of w to {24, 48, ${Math.round(W * 0.6)}, ${Math.round(H * 0.65)}}
    set icon size of icon view options of w to 96
    select file "Bozza della pagina.png" of w
  end tell`]));
  await sleep(2500);
  const film = record('quicklook', 11);
  await sleep(6000);
  say('open', tool('key', 49));
  await sleep(1500);
  say('close', tool('key', 49));
  await film;
}

const failed = [];
const attempt = async (name, f) => {
  try { await f(); } catch (e) { failed.push(name); say('FAILED', name, e.message); shot(`${name}-failed`); await closeApp(); }
};
try {
  await seed();
  const only = (process.env.FILM_ONLY || '').split(',').filter(Boolean);
  const want = (n) => only.length === 0 || only.includes(n);
  if (want('one-light')) await attempt('one-light', () => scene('one-light', {}));
  if (want('one-dark')) await attempt('one-dark', () => scene('one-dark', { theme: 'dark' }));
  if (want('three-light')) await attempt('three-light', () => scene('three-light', { tabs: 3 }));
  if (want('three-dark')) await attempt('three-dark', () => scene('three-dark', { tabs: 3, theme: 'dark' }));
  if (want('three-quiet')) await attempt('three-quiet', () => scene('three-quiet', { tabs: 3, quiet: true }));
  if (want('one-quiet')) await attempt('one-quiet', () => scene('one-quiet', { quiet: true }));
  if (want('quicklook')) await attempt('quicklook', quickLook);
  if (want('reduced-light')) {
    await attempt('reduced-light', () => scene('reduced-light', { flight: false }));
  }
} catch (e) {
  failed.push('start');
  say('FAILED', e.stack);
} finally {
  writeFileSync(join(OUT, 'log.txt'), log.join(''));
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* gone */ }
}
say(failed.length ? `FAILED ${failed.join(', ')}` : 'every scene filmed');
stretch.kill();
process.exit(failed.length ? 1 : 0);
