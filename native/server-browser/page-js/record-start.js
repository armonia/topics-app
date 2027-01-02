(function(){
  function emit(p){ try { window.__rrwebEmit && window.__rrwebEmit(JSON.stringify(p)); } catch(_){ /* page may be tearing down: rrweb emit is best-effort */ } }
  if (window.__rrwebStarted) {
    // A recorder is already live on this document (another viewer enabled DOM
    // first, or a reconnect re-asserted the mode). rrweb emits Meta+FullSnapshot
    // only at record() start, so on a static page a no-op here would starve the
    // (reset) server buffer forever — enableDomMode would time out and force the
    // JOINING viewer to video. Force a fresh checkout instead: Meta+FullSnapshot
    // re-emit for everyone (existing mirrors just rebuild once).
    try { window.rrweb.record.takeFullSnapshot(true); }
    catch(e){ emit({ kind:'error', error:String(e&&e.message||e) }); }
    return;
  }
  if (!window.rrweb || !window.rrweb.record) return;
  function start(){
    if (window.__rrwebStarted) return;
    try {
      window.__rrwebStop = window.rrweb.record({
        emit: function(event){ emit({ kind:'event', event:event }); },
        inlineStylesheet: true, inlineImages: false, collectFonts: false, recordCanvas: false,
        // Never stream password field contents in clear (explicit, not just rrweb's
        // default). Other inputs stay visible — a co-browse of a form is the point.
        maskInputOptions: { password: true },
        // input: 'all' — echo EVERY keystroke to the mirror live. rrweb's 'last'
        // only records the final value once the input settles, so a co-browse
        // user typed and saw NOTHING until blur ("scrivo e non appare"). Typing
        // is human-rate (trivial volume vs the throttled mousemove/scroll), so
        // 'all' is the right call for a real, native-feeling text input.
        sampling: { mousemove: 50, scroll: 100, media: 400, input: 'all' },
      });
      window.__rrwebStarted = true;
    } catch(e){ emit({ kind:'error', error:String(e&&e.message||e) }); }
  }
  if (document.readyState === 'interactive' || document.readyState === 'complete') start();
  else window.addEventListener('DOMContentLoaded', function(){ start(); }, { once:true });
})();
