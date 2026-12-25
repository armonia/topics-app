/**
 * A login typed halfway is held against the browser-pane cap (card 7a61541d).
 *
 * Why it is needed. Beyond `RESIDENCY_BUDGET.native` hidden browser panes the least
 * recently seen are unmounted, and unmounting closes the WKWebView
 * (`browser_close`). What a reload brings back: the cookies (the pane's data
 * store survives the close, so a login that was COMPLETED is still in) and, for
 * a task tab, the login the agent saved (`useTaskTabLoginState`). What it does
 * not bring back: a form the person was in the middle of — an email typed, a
 * password typed, a one-time code half entered. That is work an unmount loses,
 * which is exactly what `usePaneHold` is for.
 *
 * How it is seen. There is no signal from WebKit for "a login is in progress",
 * so the page is asked once, at the moment the pane is hidden, whether it holds
 * typed credentials: a password field with a value, or a username / email /
 * one-time-code field with a value. Asked once and not polled: a hidden pane
 * must not cost an eval every tick (see the live-state poll in
 * `useTauriBrowser`), and nobody types into a hidden pane. Asked at the hide and
 * not later: the eviction comes after `MIN_DWELL_MS` (4 s) plus
 * `EVICT_DELAY_MS`, and the eval answers in milliseconds.
 *
 * Bounded. The hold ends when the pane is visible again (the next hide asks
 * again) and in any case after `LOGIN_HOLD_MAX_MS`: a form left for longer has
 * usually expired on the site's side too, and an abandoned form must not keep a
 * WebContent process alive for the rest of the session.
 *
 * Not seen: a login form inside a cross-origin iframe (the page cannot read
 * it). That pane falls under the cap like any other.
 */

/** How long a typed login keeps its hidden pane loaded, at most. */
export const LOGIN_HOLD_MAX_MS = 10 * 60_000;

/**
 * Runs in the page. Returns '1' when the document holds typed credentials,
 * '0' otherwise, '' on any failure (read as "no").
 */
export const PENDING_LOGIN_JS =
  "(function(){try{" +
  "var filled=function(e){return !!e&&typeof e.value==='string'&&e.value.length>0};" +
  "var pw=document.querySelectorAll('input[type=\"password\"]');" +
  "for(var i=0;i<pw.length;i++){if(filled(pw[i]))return '1'}" +
  "var id=document.querySelectorAll('input[type=\"email\"],input[autocomplete~=\"username\"],input[autocomplete~=\"email\"],input[autocomplete~=\"one-time-code\"]');" +
  "for(var j=0;j<id.length;j++){if(filled(id[j]))return '1'}" +
  "for(var k=0;k<pw.length;k++){var f=pw[k].form;if(!f)continue;var els=f.elements||[];" +
  "for(var m=0;m<els.length;m++){var el=els[m];var t=String(el.type||'').toLowerCase();" +
  "if(el.tagName==='INPUT'&&(t===''||t==='text'||t==='tel')&&filled(el))return '1'}}" +
  "return '0'}catch(e){return ''}})()";

/**
 * The wider question an unmount off screen asks: is there text in any field, login
 * or not? The value and not a change from the default, because React copies the
 * value into the default; a prefilled field only costs a longer wait.
 */
export const TYPED_TEXT_JS =
  "(function(){try{" +
  "var q=document.querySelectorAll('input,textarea,[contenteditable]');" +
  "for(var i=0;i<q.length;i++){var e=q[i];if(e.readOnly||e.disabled)continue;" +
  "if('value' in e?e.value&&!/^(hidden|button|submit|reset|image|checkbox|radio|range|color|file)$/.test(e.type)" +
  ":e.isContentEditable&&e.textContent.trim())return '1'}" +
  "return '0'}catch(e){return ''}})()";

/** The eval's answer: only an explicit '1' means a login is in progress. */
export function parsePendingLogin(raw: unknown): boolean {
  return raw === '1';
}

export interface PendingLoginWatchDeps {
  /** Runs `PENDING_LOGIN_JS` in the pane and resolves with its string. */
  evaluate(js: string): Promise<string>;
  /** Called with the new value whenever the hold starts or ends. */
  onChange(held: boolean): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface PendingLoginWatch {
  /** Report the pane's state; a visible→hidden edge of a ready pane asks the page. */
  update(ready: boolean, visible: boolean): void;
  dispose(): void;
}

/**
 * The decision, without React: when to ask, when to hold, when to let go.
 * `useLoginInProgress` is its thin hook.
 */
export function createPendingLoginWatch(deps: PendingLoginWatchDeps): PendingLoginWatch {
  let held = false;
  let wasVisible = false;
  /** Bumped on every edge: an answer for an older edge is dropped. */
  let seq = 0;
  let expiry: unknown;
  let disposed = false;

  const set = (next: boolean) => {
    if (next === held) return;
    held = next;
    deps.onChange(next);
  };
  const clearExpiry = () => {
    if (expiry !== undefined) deps.clearTimeout(expiry);
    expiry = undefined;
  };
  const release = () => {
    seq += 1;
    clearExpiry();
    set(false);
  };

  return {
    update(ready, visible) {
      if (disposed) return;
      if (!ready || visible) {
        // Visible again (or no view to ask): the person is back on the form,
        // or there is nothing to lose. The next hide asks again.
        if (visible) wasVisible = true;
        if (!ready) wasVisible = false;
        release();
        return;
      }
      if (!wasVisible) return; // still hidden: asked already at the edge
      wasVisible = false;
      const mine = ++seq;
      deps.evaluate(PENDING_LOGIN_JS).then(
        (raw) => {
          if (disposed || mine !== seq || !parsePendingLogin(raw)) return;
          clearExpiry();
          expiry = deps.setTimeout(() => {
            expiry = undefined;
            if (mine === seq) set(false);
          }, LOGIN_HOLD_MAX_MS);
          set(true);
        },
        () => { /* a page that cannot answer holds nothing */ },
      );
    },
    dispose() {
      disposed = true;
      clearExpiry();
    },
  };
}
