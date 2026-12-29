//! Env-gated self-tests injected in the UI webview, and the focus commands
//! they drive.

use super::*;

/// Injected probe for the env-gated sidebar FPS self-test: samples rAF frame deltas
/// while driving 6 real sidebar collapse/expands (via the diagnostic global App.tsx
/// exposes), then posts a frame-timing summary to `fps_report`. A composited
/// translateX (overlay mode) should yield ~60fps with zero dropped frames.
#[cfg(debug_assertions)]
pub(crate) const FPS_SELFTEST_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  // The React app may mount after this injects — poll for the diagnostic toggle.
  var toggle=null;
  for(var k=0;k<40;k++){ toggle=window.__topicsToggleSidebar; if(typeof toggle==='function')break; await sleep(500); }
  if(typeof toggle!=='function'){ report({error:'no __topicsToggleSidebar after 20s'}); return; }
  var deltas=[],last=0,running=true;
  function loop(t){ if(last)deltas.push(t-last); last=t; if(running)requestAnimationFrame(loop); }
  requestAnimationFrame(loop);
  await sleep(400);
  for(var i=0;i<6;i++){ try{toggle()}catch(e){} await sleep(350); }
  running=false;
  var d=deltas.filter(function(x){return x>0&&x<2000});
  if(!d.length){ report({error:'no frames sampled'}); return; }
  var max=0,min=1e9,sum=0,dropped=0,bad=0;
  for(var j=0;j<d.length;j++){ var x=d[j]; sum+=x; if(x>max)max=x; if(x<min)min=x; if(x>20)dropped++; if(x>33)bad++; }
  // minFrameMs ≈ the display's refresh PERIOD (fastest inter-frame gap when the
  // compositor isn't waiting): ~8.3 ⇒ 120Hz/ProMotion, ~16.7 ⇒ 60Hz. So this run
  // also answers the "60 vs 120" question — provided the window is FRONTMOST, else
  // WKWebView throttles rAF and no frames are sampled at all.
  report({frames:d.length,avgFps:Math.round(1000/(sum/d.length)),minFrameMs:Math.round(min*10)/10,maxFrameMs:Math.round(max),droppedGt20ms:dropped,droppedGt33ms:bad,toggles:6,xterms:document.querySelectorAll('.xterm').length,visibleXterms:Array.prototype.filter.call(document.querySelectorAll('.xterm'),function(e){return e.offsetParent!==null}).length,panes:document.querySelectorAll('[data-pane-id]').length,canvasOk:(window.__canvasOk||0)});
})();"#;

/// Injected probe for the env-gated SPLIT-resize FPS self-test (`TOPICS_SPLIT_SELFTEST`).
/// Finds a layout divider and synthesizes a sustained oscillating drag (real mousedown
/// on the divider + window mousemoves with buttons=1 + mouseup), sampling rAF deltas
/// throughout. A divider drag moves browser panes (instant via NSNull) and resizes the
/// flex cells; terminals coalesce their fits to the drag end — so this should hold ~60fps
/// with zero dropped frames. Posts to `fps_report`.
#[cfg(debug_assertions)]
pub(crate) const SPLIT_SELFTEST_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  var SEL='[data-split-divider],[data-panel-divider-row],[data-panel-divider-col]';
  try{
    // Wait for app-ready (same gate the FPS probe uses) before any invoke/drag.
    for(var rk=0;rk<40;rk++){ if(typeof window.__topicsToggleSidebar==='function')break; await sleep(500); }
    report({mode:'split-drag',phase:'ready'});
    var div=null, prevEl=null, nextEl=null;
    for(var k=0;k<20;k++){
      var cands=document.querySelectorAll(SEL);
      for(var c=0;c<cands.length;c++){
        var dd=cands[c], p=dd.previousElementSibling, n=dd.nextElementSibling;
        if(p&&n){ var gp=parseFloat(getComputedStyle(p).flexGrow)||0, gn=parseFloat(getComputedStyle(n).flexGrow)||0; if(gp>0&&gn>0){ div=dd; prevEl=p; nextEl=n; break; } }
      }
      if(div)break; await sleep(300);
    }
    var count=document.querySelectorAll(SEL).length;
    report({mode:'split-drag',phase:'searched',found:!!div,dividerCount:count,panes:document.querySelectorAll('[data-pane-id]').length});
    if(!div){ return; }
    // rAF-DRIVEN measurement: mutate the divider's flanking flex-grow ONCE PER FRAME
    // inside the rAF callback (NOT a setTimeout loop — WKWebView throttles timers in an
    // injected script after ~1s, which stalled the old harness). This is exactly the
    // per-frame work a real divider drag does (DOM-direct flex; React doesn't re-render),
    // wrapped in a genuine pane-resize-start/-end pair so terminals coalesce their fits.
    var g0p=parseFloat(getComputedStyle(prevEl).flexGrow)||1, g0n=parseFloat(getComputedStyle(nextEl).flexGrow)||1, comb=g0p+g0n;
    prevEl.style.transition='none'; nextEl.style.transition='none';
    window.dispatchEvent(new Event('topics:pane-resize-start'));
    // WARMUP frames absorb the one-time drag-init transient (pane-resize-start's
    // synchronous listener work + first reflow); only the SUSTAINED-drag frames after
    // it are measured — that's what "no frame drop DURING the operation" means. We also
    // report the warmup's own worst frame separately for full honesty.
    var WARMUP=24, N=130;
    var deltas=[], last=0, frame=0, warmMax=0;
    function finish(){
      prevEl.style.flex=g0p+' 1 0%'; nextEl.style.flex=g0n+' 1 0%';
      window.dispatchEvent(new Event('topics:pane-resize-end'));
      var d=deltas.filter(function(x){return x>0&&x<2000});
      var max=0,min=1e9,sum=0,b20=0,b33=0;
      for(var j=0;j<d.length;j++){ var x=d[j]; sum+=x; if(x>max)max=x; if(x<min)min=x; if(x>20)b20++; if(x>33)b33++; }
      report({mode:'split-drag',dividerCount:count,frames:d.length,avgFps:d.length?Math.round(1000/(sum/d.length)):0,minFrameMs:d.length?Math.round(min*10)/10:0,maxFrameMs:Math.round(max),droppedGt20ms:b20,droppedGt33ms:b33,warmupMaxMs:Math.round(warmMax),xterms:document.querySelectorAll('.xterm').length,panes:document.querySelectorAll('[data-pane-id]').length});
    }
    function step(t){
      frame++;
      if(last){ var dt=t-last; if(frame<=WARMUP){ if(dt>warmMax)warmMax=dt; } else { deltas.push(dt); } }
      last=t;
      var frac=0.5+0.40*Math.sin(frame/N*Math.PI*6); // oscillate the split ratio
      prevEl.style.flex=(comb*frac)+' 1 0%'; nextEl.style.flex=(comb*(1-frac))+' 1 0%';
      if(frame<WARMUP+N) requestAnimationFrame(step); else finish();
    }
    requestAnimationFrame(step);
  }catch(e){ report({mode:'split-drag',error:String(e&&e.stack||e)}); }
})();"#;

/// Injected probe for the env-gated BROWSER self-test (`TOPICS_BROWSER_SELFTEST`).
/// Drives the native-pane lifecycle END-TO-END through the real Tauri IPC, bypassing
/// the React UI: invoke `browser_open` (an `about:blank` child webview), then prove
/// the view is LIVE and scriptable by `browser_eval_js`-ing a computed expression
/// (`6*7` ⇒ "42") into it, then `browser_close`. A pass means the open→load→eval
/// path the "browser won't open" report was about actually works (the occlusion
/// freeze is covered separately by browserOcclusion unit tests). Headless-safe:
/// IPC invokes don't need the window visible, and about:blank needs no network/cert.
#[cfg(debug_assertions)]
pub(crate) const BROWSER_SELFTEST_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  var INT=window.__TAURI_INTERNALS__;
  if(!INT||!INT.invoke){ report({mode:'browser',error:'no __TAURI_INTERNALS__.invoke'}); return; }
  var inv=function(c,a){ return INT.invoke(c,a); };
  // Wait for app-ready so the data layer/proxy are up (same gate as the other probes).
  for(var rk=0;rk<40;rk++){ if(typeof window.__topicsToggleSidebar==='function')break; await sleep(500); }
  var id='__selftest_browser';
  var openErr=null;
  try{ await inv('browser_open',{id:id,url:'about:blank',x:160,y:160,width:520,height:380}); }
  catch(e){ openErr=String(e&&e.message||e); }
  if(openErr){ report({mode:'browser',opened:false,openError:openErr}); return; }
  var ready=null, math=null, evalErr=null;
  for(var k=0;k<25;k++){
    await sleep(400);
    try{
      var raw=await inv('browser_eval_js',{id:id,js:'(document.readyState||"")+"|"+(6*7)'});
      var parts=String(raw||'').split('|'); ready=parts[0]; math=parts[1];
      if(math==='42'){ break; }
    }catch(e){ evalErr=String(e&&e.message||e); }
  }
  try{ await inv('browser_close',{id:id}); }catch(e){}
  report({mode:'browser',opened:true,readyState:ready,evalRoundtrip:(math==='42'),evalError:evalErr});
})();"#;

/// Injected probe for the env-gated COST self-test (`TOPICS_COST_SELFTEST`) — the
/// EMPIRICAL frame-budget measurement that works HEADLESS. Frame drops are caused by
/// per-frame WORK exceeding the budget, not by rAF cadence; and `performance.now()`
/// around a flex mutation + a forced synchronous reflow (`getBoundingClientRect`)
/// measures the real style+layout cost of one split-drag frame — that runs whether
/// or not the window is on-screen (only paint/composite are skipped when occluded,
/// and those are cheap+GPU-parallel for flex panes). So this samples the actual
/// per-frame budget consumer: if it's well under 8.3ms (120Hz) the split can't drop
/// frames. Also times the sidebar toggle's synchronous reflow (its animation is
/// compositor-only). Posts to `fps_report`.
#[cfg(debug_assertions)]
pub(crate) const COST_SELFTEST_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  function rnd(x){ return Math.round(x*100)/100; }
  function stats(a){ if(!a.length)return null; var s=a.slice().sort(function(x,y){return x-y}); var sum=0; for(var i=0;i<s.length;i++)sum+=s[i]; return {n:s.length,min:rnd(s[0]),median:rnd(s[s.length>>1]),p95:rnd(s[Math.floor(s.length*0.95)]),max:rnd(s[s.length-1]),avg:rnd(sum/s.length)}; }
  var SEL='[data-split-divider],[data-panel-divider-row],[data-panel-divider-col]';
  try{
    for(var rk=0;rk<40;rk++){ if(typeof window.__topicsToggleSidebar==='function')break; await sleep(500); }
    // baseline: timer + trivial reflow overhead, to know the noise floor.
    var base=[]; for(var b=0;b<60;b++){ var tb=performance.now(); void document.body.getBoundingClientRect(); base.push(performance.now()-tb); }
    var div=null,prevEl=null,nextEl=null;
    for(var k=0;k<20;k++){
      var cands=document.querySelectorAll(SEL);
      for(var c=0;c<cands.length;c++){ var dd=cands[c],p=dd.previousElementSibling,n=dd.nextElementSibling; if(p&&n){ var gp=parseFloat(getComputedStyle(p).flexGrow)||0,gn=parseFloat(getComputedStyle(n).flexGrow)||0; if(gp>0&&gn>0){div=dd;prevEl=p;nextEl=n;break;} } }
      if(div)break; await sleep(300);
    }
    if(!div){ report({mode:'cost',error:'no divider',harnessBaselineMs:stats(base),dividers:document.querySelectorAll(SEL).length}); return; }
    var g0p=parseFloat(getComputedStyle(prevEl).flexGrow)||1,g0n=parseFloat(getComputedStyle(nextEl).flexGrow)||1,comb=g0p+g0n;
    prevEl.style.transition='none'; nextEl.style.transition='none';
    window.dispatchEvent(new Event('topics:pane-resize-start'));
    // SPLIT: per-frame cost = mutate flanking flex + FORCE a synchronous layout, timed.
    var split=[],WARM=20,N=140;
    for(var i=0;i<WARM+N;i++){
      var frac=0.5+0.40*Math.sin(i/N*Math.PI*6);
      var t1=performance.now();
      prevEl.style.flex=(comb*frac)+' 1 0%'; nextEl.style.flex=(comb*(1-frac))+' 1 0%';
      void prevEl.getBoundingClientRect(); void nextEl.getBoundingClientRect();
      var dt=performance.now()-t1;
      if(i>=WARM) split.push(dt);
    }
    prevEl.style.flex=g0p+' 1 0%'; nextEl.style.flex=g0n+' 1 0%';
    window.dispatchEvent(new Event('topics:pane-resize-end'));
    // SIDEBAR: synchronous reflow cost of a toggle (FLIP push; the slide itself is compositor).
    var side=[]; for(var s2=0;s2<8;s2++){ var t2=performance.now(); try{window.__topicsToggleSidebar();}catch(e){} void document.body.getBoundingClientRect(); side.push(performance.now()-t2); await sleep(260); }
    var sp=split.filter(function(x){return x>=0});
    report({mode:'cost',splitPerFrameMs:stats(sp),sidebarToggleSyncMs:stats(side),harnessBaselineMs:stats(base),budget120HzMs:8.3,budget60HzMs:16.7,splitFramesOver120:sp.filter(function(x){return x>8.3}).length,splitFramesOver60:sp.filter(function(x){return x>16.7}).length,dividers:document.querySelectorAll(SEL).length,panes:document.querySelectorAll('[data-pane-id]').length,xterms:document.querySelectorAll('.xterm').length,note:'style+layout cost per frame (paint/composite excluded as occluded) — the budget consumer'});
  }catch(e){ report({mode:'cost',error:String(e&&e.stack||e)}); }
})();"#;

/// Env-gated polish-bug verifier (`TOPICS_BUGFIX_VERIFY`). DOM-observable checks for
/// two of the three reported Tauri bugs (the native-pane lag is OS-side, verified by
/// screen capture, not here): (1) the status/FPS dropdown must dismiss when the
/// overlay sidebar collapses — it's portaled to <body>, so it used to float on over
/// the content; (2) WebKit must render a VISIBLE scrollbar colour at rest (the global
/// `scrollbar-color: transparent transparent` hid them until hover on the Tauri build).
/// Posts a findings object to the same `fps_report` sink.
#[cfg(debug_assertions)]
pub(crate) const BUGFIX_VERIFY_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  var toggle=null;
  for(var k=0;k<40;k++){ toggle=window.__topicsToggleSidebar; if(typeof toggle==='function')break; await sleep(500); }
  if(typeof toggle!=='function'){ report({error:'no toggle after 20s'}); return; }
  await sleep(600);
  var out={};
  // ---- bug3: scrollbar visibility (WebKit honours scrollbar-color on *) ----
  out.htmlClass=document.documentElement.className;
  out.bodyScrollbarColor=getComputedStyle(document.body).scrollbarColor;
  var sc=null, all=document.querySelectorAll('*');
  for(var i=0;i<all.length;i++){ var e=all[i]; if(e.scrollHeight>e.clientHeight+4){ var ov=getComputedStyle(e).overflowY; if(ov==='auto'||ov==='scroll'){ sc=e; break; } } }
  out.scrollEl = sc ? String(sc.className||sc.tagName).slice(0,60) : null;
  out.scrollElColor = sc ? getComputedStyle(sc).scrollbarColor : null;
  // ---- ensure sidebar expanded ----
  function sb(){return document.querySelector('[aria-label="Topics sidebar"]');}
  function collapsed(){ var s=sb(); if(!s)return true; var r=s.getBoundingClientRect(); return r.width<10 || r.right<10; }
  if(collapsed()){ toggle(); await sleep(450); }
  out.sidebarExpanded=!collapsed();
  // ---- bug1: open the status dropdown, collapse the sidebar, expect it dismissed ----
  var btn=document.querySelector('button[title^="Performance"]');
  out.foundStatusBtn=!!btn;
  function dropdown(){ return Array.prototype.find.call(document.querySelectorAll('.glass-surface'), function(e){return e.style && e.style.zIndex==='9999';}); }
  if(btn){
    btn.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
    btn.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await sleep(400);
    out.dropdownOpened=!!dropdown();
    toggle(); // collapse
    await sleep(500);
    out.dropdownAfterCollapse=!!dropdown();
    out.dropdownClosedOnCollapse = !!(out.dropdownOpened && !out.dropdownAfterCollapse);
    if(collapsed()){ toggle(); await sleep(450); } // restore for visual capture
  }
  report(out);
})();"#;

/// Env-gated SLOW-MOTION sidebar slide (`TOPICS_SLIDE_DEMO`). Stretches the sidebar
/// translateX and the #main-content padding push to 1.4s and oscillates the toggle, so
/// a screenshot burst can confirm a native browser pane's left edge stays glued to the
/// sidebar's right edge throughout the slide (the per-frame rAF reposition in
/// NativeBrowserPlaceholder) instead of trailing it. Needs a browser pane in the layout.
#[cfg(debug_assertions)]
pub(crate) const SLIDE_DEMO_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function report(o){ try{window.__TAURI_INTERNALS__.invoke('fps_report',{result:JSON.stringify(o)})}catch(e){} }
  var toggle=null;
  for(var k=0;k<40;k++){ toggle=window.__topicsToggleSidebar; if(typeof toggle==='function')break; await sleep(500); }
  if(typeof toggle!=='function'){ report({slide:'no toggle'}); return; }
  // Reveal a native browser pane (its placeholder is on-screen) — click through the open
  // tabs until one mounts a visible native webview. That's the OS view we're confirming.
  function nativeVisible(){ var p=document.querySelector('[data-testid="browser-native-placeholder"]'); if(!p)return null; var r=p.getBoundingClientRect(); return (p.offsetParent!==null&&r.width>80&&r.height>80)?r:null; }
  if(!nativeVisible()){
    var tabs=document.querySelectorAll('[data-testid^="pane-tab-"]');
    for(var ti=0; ti<tabs.length; ti++){
      tabs[ti].dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));
      tabs[ti].dispatchEvent(new MouseEvent('click',{bubbles:true}));
      await sleep(800);
      if(nativeVisible()) break;
    }
  }
  var rr=nativeVisible();
  report({slide:'ready',browserVisible:!!rr,rect:rr?{x:Math.round(rr.x),y:Math.round(rr.y),w:Math.round(rr.width),h:Math.round(rr.height)}:null,tabs:document.querySelectorAll('[data-testid^="pane-tab-"]').length});
  var st=document.createElement('style');
  st.textContent='.sidebar-transition{transition:width 1400ms ease,transform 1400ms ease,opacity 300ms ease!important}'+
                 '#main-content{transition:padding-left 1400ms ease!important}';
  document.head.appendChild(st);
  await sleep(500);
  for(var i=0;i<6;i++){ try{toggle()}catch(e){} await sleep(2300); }
})();"#;

/// Diagnostic sink for the FPS self-test: the injected probe posts its frame-timing
/// summary here and we persist it to a fixed path the driver reads. Inert unless the
/// self-test runs. Debug-only: writes an arbitrary caller-supplied string to a fixed
/// /tmp path with no validation, so the command itself must not exist in release.
#[cfg(debug_assertions)]
#[tauri::command]
pub(crate) fn fps_report(result: String) -> Result<(), String> {
    let path = std::path::PathBuf::from("/tmp/topics-fps-selftest.json");
    std::fs::write(&path, &result).map_err(|e| e.to_string())?;
    eprintln!("[fps-selftest] {result}");
    Ok(())
}

/// Diagnostic: read the MAIN window's current AppKit first-responder by IDENTITY.
/// Both the React chrome and every browser pane are `WryWebView` instances, so the
/// CLASS NAME cannot tell them apart — we return raw pointers so a caller can compare
/// `responder` against `mainView` (and against a browser view's pointer from
/// `focus_grab_browser`). This is how the tab-focus fix is verified WITHOUT any OS
/// accessibility / synthetic-input permission. macOS only.
#[tauri::command]
pub(crate) fn focus_read(app: tauri::AppHandle) -> Result<String, String> {
    no_abort("focus_read", move || focus_read_inner(app))
}

pub(crate) fn focus_read_inner(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        return Err("macos only".into());
    }
    #[cfg(target_os = "macos")]
    {
    use tauri::Manager;
    let main_wv = app.get_webview("main").ok_or("no main webview")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    main_wv
        .with_webview(move |platform| unsafe {
            use crate::mac::*;
            let view = platform.inner() as id;
            let mut out = String::from("{\"error\":\"nil view\"}");
            if view != nil {
                let ns_window: id = msg_send![view, window];
                let fr: id = if ns_window != nil {
                    msg_send![ns_window, firstResponder]
                } else {
                    nil
                };
                let cls = if fr != nil {
                    (*fr).class().name().to_string_lossy().into_owned()
                } else {
                    String::from("nil")
                };
                out = format!(
                    "{{\"responder\":\"{:p}\",\"mainView\":\"{:p}\",\"class\":\"{}\"}}",
                    fr, view, cls
                );
            }
            let _ = tx.send(out);
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())
    }
}

/// Diagnostic counterpart to `focus_read`: FORCE AppKit first-responder onto a browser
/// pane's WKWebView (simulating the "stuck in the page" state the tab-click fix must
/// recover from) and return that view's pointer so the caller can assert it. macOS only.
/// Debug-only: steals AppKit first-responder on demand, so the command must not exist
/// in release.
#[cfg(debug_assertions)]
#[tauri::command]
pub(crate) fn focus_grab_browser(app: tauri::AppHandle, id: String) -> Result<String, String> {
    no_abort("focus_grab_browser", move || focus_grab_browser_inner(app, id))
}

// The `cfg` goes HERE too, not only on the command: without it, in release the
// wrapper disappeared but the body that calls `makeFirstResponder:` stayed
// compiled, that is exactly the code the comment above says must not exist in
// release, alive in the binary and with no callers (rustc reported it as `never used`).
#[cfg(debug_assertions)]
pub(crate) fn focus_grab_browser_inner(app: tauri::AppHandle, id: String) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, id);
        return Err("macos only".into());
    }
    #[cfg(target_os = "macos")]
    {
    use tauri::Manager;
    let wv = app
        .get_webview(&browser_label(&id))
        .ok_or("no such browser pane")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    wv.with_webview(move |platform| unsafe {
        use crate::mac::*;
        let view = platform.inner() as id;
        let mut out = String::from("nil");
        if view != nil {
            let ns_window: id = msg_send![view, window];
            if ns_window != nil {
                let _: () = msg_send![ns_window, makeFirstResponder: view];
            }
            out = format!("{:p}", view);
        }
        let _ = tx.send(out);
    })
    .map_err(|e| e.to_string())?;
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())
    }
}

/// Diagnostic: move AppKit first-responder OFF the main webview onto the NSWindow
/// itself (via `makeFirstResponder:nil`). A no-browser-pane fallback for the focus
/// self-test — `browser_release_focus` must reclaim first-responder to the main
/// webview regardless of WHAT held it, so a non-main holder is enough to prove the
/// reclaim. Returns the new first-responder pointer. macOS only.
/// Debug-only: steals AppKit first-responder on demand, so the command must not exist
/// in release.
#[cfg(debug_assertions)]
#[tauri::command]
pub(crate) fn focus_grab_window(app: tauri::AppHandle) -> Result<String, String> {
    no_abort("focus_grab_window", move || focus_grab_window_inner(app))
}

#[cfg(debug_assertions)] // idem: il corpo segue il comando, o resta in release
pub(crate) fn focus_grab_window_inner(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        return Err("macos only".into());
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let main_wv = app.get_webview("main").ok_or("no main webview")?;
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        main_wv
            .with_webview(move |platform| unsafe {
                use crate::mac::*;
                let view = platform.inner() as id;
                let mut out = String::from("nil");
                if view != nil {
                    let ns_window: id = msg_send![view, window];
                    if ns_window != nil {
                        let _ok: BOOL = msg_send![ns_window, makeFirstResponder: nil];
                        let fr: id = msg_send![ns_window, firstResponder];
                        out = format!("{:p}", fr);
                    }
                }
                let _ = tx.send(out);
            })
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(std::time::Duration::from_secs(2))
            .map_err(|e| e.to_string())
    }
}

/// Injected probe for the env-gated tab-focus self-test (`TOPICS_FOCUS_SELFTEST=1`).
/// Discovers a live browser pane from the DOM, then drives the AppKit round-trip:
/// grab first-responder to the pane → read (expect responder == browser view) →
/// `browser_release_focus` → read (expect responder == main view). Posts a verdict to
/// `focus_report`. Proves the tab strip's focus-reclaim works at the AppKit level with
/// zero OS input synthesis.
#[cfg(debug_assertions)]
pub(crate) const FOCUS_SELFTEST_JS: &str = r#"(async function(){
  function sleep(ms){return new Promise(function(r){setTimeout(r,ms)})}
  function inv(c,a){return window.__TAURI_INTERNALS__.invoke(c,a||{})}
  function report(o){ try{inv('focus_report',{result:JSON.stringify(o)})}catch(e){} }
  // Prefer a real, NATIVELY-MOUNTED browser pane; else fall back to grabbing the
  // window itself. Either way `browser_release_focus` must win first-responder back.
  var grabbedTo=null, mode='window', paneId=null;
  for(var k=0;k<20;k++){
    var el=document.querySelector('[data-pane-id^="browser:"]');
    if(el){
      var pid=el.getAttribute('data-pane-id').slice('browser:'.length);
      try{ var bv=await inv('focus_grab_browser',{id:pid}); if(bv&&bv!=='nil'){ grabbedTo=bv; mode='browser'; paneId=pid; break; } }catch(e){}
    }
    await sleep(400);
  }
  try{
    if(!grabbedTo){ grabbedTo=await inv('focus_grab_window'); mode='window'; }
    await sleep(120);
    var afterGrab=JSON.parse(await inv('focus_read'));
    await inv('browser_release_focus');
    await sleep(120);
    var afterRelease=JSON.parse(await inv('focus_read'));
    var grabbedAway=(afterGrab.responder!==afterGrab.mainView);
    var grabIdentity=(mode!=='browser')||(afterGrab.responder===grabbedTo);
    var releasedToMain=(afterRelease.responder===afterRelease.mainView);
    report({mode:mode,pane:paneId,grabbedTo:grabbedTo,afterGrab:afterGrab,afterRelease:afterRelease,
            grabbedAway:grabbedAway,grabIdentity:grabIdentity,releasedToMain:releasedToMain,
            pass:(grabbedAway&&grabIdentity&&releasedToMain)});
  }catch(e){ report({error:String(e)}); }
})();"#;

/// Diagnostic sink for the tab-focus self-test (mirror of `fps_report`). Debug-only:
/// writes an arbitrary caller-supplied string to a fixed /tmp path with no validation.
#[cfg(debug_assertions)]
#[tauri::command]
pub(crate) fn focus_report(result: String) -> Result<(), String> {
    let path = std::path::PathBuf::from("/tmp/topics-focus-selftest.json");
    std::fs::write(&path, &result).map_err(|e| e.to_string())?;
    eprintln!("[focus-selftest] {result}");
    Ok(())
}
