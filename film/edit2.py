p = 'film/film.mjs'; s = open(p).read()
def r(a, b):
    global s
    assert a in s, a[:80]
    s = s.replace(a, b, 1)
r("async function scene(name, { tabs = 1, theme = 'light', flight = true }) {", "async function scene(name, { tabs = 1, theme = 'light', flight = true, quiet: still = false }) {")
r("  const film = record(name, 12);\n  await sleep(7000);", """  const film = still ? sleep(10000) : record(name, 12);
  await sleep(7000);
  for (const who of ['main', 'torn']) {
    await run(who, `
      const out = (window.__probe = []); const start = performance.now(); let last = '';
      const look = () => {
        const sk = [...document.querySelectorAll('[data-testid="chat-skeleton"]')].some((e) => e.getBoundingClientRect().width > 0);
        const list = [...document.querySelectorAll('[data-testid="chat-message-list"]')].find((e) => e.getBoundingClientRect().width > 0);
        const tab = document.querySelector('[data-pane-id][data-focused="true"]');
        const now = [sk ? 'grey' : 'text', list ? list.scrollHeight + '/' + Math.round(list.scrollTop) + ' rows ' + list.querySelectorAll('[data-item-index]').length : 'no list', document.querySelector('[data-testid="grid-welcome"]') ? 'WELCOME' : '', tab?.dataset.paneId.slice(0, 4) ?? 'none'].join(' ');
        out.frames = (out.frames ?? 0) + 1;
        if (now !== last) out.push(Date.now() + ' #' + out.frames + ' ' + now);
        last = now;
        if (performance.now() - start < 6000) requestAnimationFrame(look);
      };
      look();`);
  }""")
r("  const [first, last] = (await seen)", """  for (const who of ['main', 'torn']) {
    const probe = await run(who, `return { frames: window.__probe.frames, log: [...window.__probe] }`, 4000).catch(() => null);
    say(who, 'drew', probe?.frames, 'frames in 6 s\\n' + (probe?.log ?? ['closed']).map((l) => l.replace(/^\\d+/, (t) => `${Number(t) - pressed}`)).join('\\n'));
  }
  say('shell', quiet('tail', ['-2', join(homedir(), 'Library/Logs/topics-window.log')]));
  const [first, last] = (await seen)""")
r("  if (want('quicklook'))", "  if (want('three-quiet')) await attempt('three-quiet', () => scene('three-quiet', { tabs: 3, quiet: true }));\n  if (want('one-quiet')) await attempt('one-quiet', () => scene('one-quiet', { quiet: true }));\n  if (want('quicklook'))")
open(p, 'w').write(s)

p = 'film/workflow.yml'; s = open(p).read()
r("""  check:
    runs-on: macos-26-intel""", """  check:
    strategy:
      fail-fast: false
      matrix:
        os: ${{ fromJSON(inputs.os || '["macos-26-intel","macos-26"]') }}
    runs-on: ${{ matrix.os }}""")
r("""        description: "Scenes, by comma"
        required: false
        default: ""
""", """        description: "Scenes, by comma"
        required: false
        default: ""
      os:
        description: "The Macs, as a JSON list"
        required: false
        default: '["macos-26-intel","macos-26"]'
""")
s = s.replace('-n film-app -D built', '-n "film-app-${{ matrix.os }}" -D built').replace('name: film-app\n', 'name: film-app-${{ matrix.os }}\n').replace('name: film\n', 'name: film-${{ matrix.os }}\n')
r("          workspaces: desktop-tauri/src-tauri\n", "          workspaces: desktop-tauri/src-tauri\n          key: film-${{ matrix.os }}\n")
open(p, 'w').write(s)
print('ok')
