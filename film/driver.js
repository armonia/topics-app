// Runs what film.mjs asks inside each window of the app.
(() => {
  const who = new URLSearchParams(location.search).has('space') ? 'torn' : 'main';
  const base = 'http://127.0.0.1:4999';
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  (async () => {
    for (;;) {
      try {
        const { id, code } = await (await fetch(`${base}/next?who=${who}`)).json();
        if (!id) continue;
        let out;
        try { out = await new AsyncFunction(code)(); } catch (e) { out = { error: String(e) }; }
        await fetch(`${base}/result`, { method: 'POST', body: JSON.stringify({ id, out: out ?? null }) });
      } catch { await new Promise((r) => setTimeout(r, 300)); }
    }
  })();
})();
