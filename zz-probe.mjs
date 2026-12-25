// TEMPORARY, removed before delivery: what does WebKit remember of a failed chunk across a reload?
import http from 'node:http';
import { chromium, webkit } from '@playwright/test';

let down = false;
const seen = [];
const SW = `self.addEventListener('fetch', (e) => { const u = new URL(e.request.url);
  if (u.pathname.startsWith('/assets/')) e.respondWith(fetch(e.request)); });`;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (down) return req.socket.destroy();
  seen.push(req.url);
  const send = (type, body, cache = 'no-cache') => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache }); res.end(body); };
  if (u.pathname === '/sw.js') return send('text/javascript', SW);
  const immutable = 'public, max-age=31536000, immutable';
  if (u.pathname === '/assets/entry.js') return send('text/javascript', `import {d} from './dep.js'; export const v = 'entry+' + d;`, immutable);
  if (u.pathname === '/assets/dep.js') return send('text/javascript', `export const d = 'dep';`, immutable);
  send('text/html', '<!doctype html><title>probe</title>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://localhost:${server.address().port}`;

const tryImport = (page, url) => page.evaluate((u) => Promise.race([import(u).then((m) => m.v ?? m.d, (e) => 'FAIL ' + e.message), new Promise((r) => setTimeout(() => r('HANG'), 6000))]), url);
const cures = {
  none: async () => {},
  fetchReload: (page) => page.evaluate(() => Promise.allSettled(['/assets/entry.js', '/assets/dep.js'].map((u) => fetch(u, { cache: 'reload' }).then((r) => r.arrayBuffer())))),
  fetchDefault: (page) => page.evaluate(() => Promise.allSettled(['/assets/entry.js', '/assets/dep.js'].map((u) => fetch(u).then((r) => r.arrayBuffer())))),
};
for (const engine of [webkit]) {
  const browser = await engine.launch();
  for (const sw of [true, false]) for (const preload of [true, false]) for (const nav of ['replace', 'reload', 'assign']) {
    const name = 'none', when = 'beforeReload';
    const cure = cures.none;
    const tally = {};
    for (let round = 0; round < 3; round++) {
      const context = await browser.newContext();
      const page = await context.newPage();
      down = false;
      await page.goto(origin);
      if (sw) {
        await page.evaluate(async () => { await navigator.serviceWorker.register('/sw.js'); const w = (await navigator.serviceWorker.ready).active; await new Promise((d) => { const c = () => w.state === 'activated' && d(); w.addEventListener('statechange', c); c(); }); });
        await page.reload();
      }
      down = true;
      if (preload) await page.evaluate(() => { for (const h of ['/assets/entry.js', '/assets/dep.js']) { const l = document.createElement('link'); l.rel = 'modulepreload'; l.crossOrigin = ''; l.href = h; document.head.append(l); } });
      const whileDown = await tryImport(page, '/assets/entry.js');
      down = false;
      if (when === 'beforeReload') await cure(page);
      if (nav === 'reload') await page.reload();
      else await Promise.all([page.waitForURL('**bust=1'), page.evaluate((how) => { setTimeout(() => window.location[how]('/?bust=1')); }, nav)]);
      seen.length = 0;
      const plain = await tryImport(page, '/assets/entry.js');
      const asked = seen.filter((s) => s.includes('/assets/')).join(',') || 'nothing';
      const fresh = await tryImport(page, '/assets/entry.js?retry=1');
      const dep = await tryImport(page, '/assets/dep.js');
      const tab = await context.newPage();
      await tab.goto(origin);
      const other = await tryImport(tab, '/assets/entry.js');
      const key = `down=${whileDown.slice(0, 4)} plain=${plain} asked=${asked} fresh=${fresh} dep=${dep} newTab=${other}`;
      tally[key] = (tally[key] ?? 0) + 1;
      await context.close();
    }
    console.log(`${engine.name()} sw=${sw} preload=${preload} nav=${nav}`, JSON.stringify(tally));
  }
  await browser.close();
}
server.close();
