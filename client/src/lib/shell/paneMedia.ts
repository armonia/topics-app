/**
 * Scripts that act on the <audio>/<video> of a native pane's page.
 *
 * Hiding a native view does not silence it: WebKit keeps playing audio from a
 * hidden view. Every path that hides a page the person should no longer hear
 * has to pause its media explicitly. The walk covers the document and its
 * same-origin frames (cross-origin frames throw on access and are skipped); a
 * bare .mp3 opened in a pane is a WebKit media document, whose player is a
 * <video> element, so it is covered too.
 */
const WALK_PLAYING =
  "function walk(d,f){d.querySelectorAll('audio,video').forEach(function(m){if(!m.paused&&!m.ended)f(m)});d.querySelectorAll('iframe').forEach(function(fr){try{if(fr.contentDocument)walk(fr.contentDocument,f)}catch(e){ /* cross-origin frames throw on access; skip them */ }})}";

/** Pause what is playing and remember it, so `RESUME_MEDIA_JS` replays exactly that. */
export const PAUSE_MEDIA_JS =
  `(function(){try{var w=window,l=[];${WALK_PLAYING}walk(document,function(m){m.pause();l.push(m)});w.__topicsPausedMedia=(w.__topicsPausedMedia||[]).concat(l);return String(l.length)}catch(e){return ''}})()`;

export const RESUME_MEDIA_JS =
  "(function(){try{var w=window,l=w.__topicsPausedMedia||[];w.__topicsPausedMedia=[];l.forEach(function(m){if(m.isConnected&&m.paused){var p=m.play();if(p&&p.catch)p.catch(function(){ /* a replay refused by autoplay policy is fine */ })}});return String(l.length)}catch(e){return ''}})()";

/**
 * Documents the guard below listens on: the page and its same-origin frames.
 * A `play` event does not cross a frame boundary, so each document needs its own listener.
 */
const WALK_DOCS =
  "function docs(d,f){f(d);d.querySelectorAll('iframe').forEach(function(fr){try{if(fr.contentDocument)docs(fr.contentDocument,f)}catch(e){ /* cross-origin frames throw on access; skip them */ }})}";

/**
 * Pause everything, forget it, and keep the page quiet: the person closed the surface.
 *
 * One pause is not enough. Media that starts AFTER the close (the next track of
 * a playlist, a YouTube autoplay) would sound again from a window nobody sees,
 * so a capture listener on `play` pauses whatever starts while the guard is on.
 * `play` does not bubble, but a capture listener on the document still sees it.
 * Installing twice is a no-op. The remembered list is emptied too, so a later
 * resume of a heavy-pane pause cannot replay media the person stopped by closing.
 *
 * Out of reach, by design: cross-origin frames (no access) and Web Audio
 * (`AudioContext` has no element to pause).
 */
export const STOP_MEDIA_JS =
  `(function(){try{var w=window,n=0;${WALK_PLAYING}${WALK_DOCS}if(!w.__topicsSilenceGuard){w.__topicsSilenceGuard=function(e){var m=e.target;if(m&&typeof m.pause==='function')m.pause()};w.__topicsSilencedDocs=[]}docs(document,function(d){if(w.__topicsSilencedDocs.indexOf(d)<0){d.addEventListener('play',w.__topicsSilenceGuard,true);w.__topicsSilencedDocs.push(d)}});walk(document,function(m){m.pause();n++});w.__topicsPausedMedia=[];return String(n)}catch(e){return ''}})()`;

/** The surface is open again: media may start freely. Nothing is resumed, the person presses play. */
export const RELEASE_MEDIA_JS =
  "(function(){try{var w=window,g=w.__topicsSilenceGuard;if(!g)return '0';(w.__topicsSilencedDocs||[]).forEach(function(d){d.removeEventListener('play',g,true)});w.__topicsSilenceGuard=null;w.__topicsSilencedDocs=[];return '1'}catch(e){return ''}})()";
