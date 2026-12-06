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
 * Pause everything and forget it: the person closed the surface. The remembered
 * list is emptied too, so a later resume of a heavy-pane pause cannot replay
 * media the person stopped by closing.
 */
export const STOP_MEDIA_JS =
  `(function(){try{var w=window,n=0;${WALK_PLAYING}walk(document,function(m){m.pause();n++});w.__topicsPausedMedia=[];return String(n)}catch(e){return ''}})()`;
