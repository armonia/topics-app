/**
 * Browser pane addresses: what is stored, what the loader gets, what this device
 * opens.
 *
 * The white-screen bug behind the split: rewriting localhost to the host of the
 * device that received `browser:navigate` turned a reachable
 * `http://localhost:3000` into an unreachable https one for every other machine
 * that loaded the page. A pane therefore stores the original address
 * (`resolveBrowserNavigateUrl`), and only a remote web client's own frame gets
 * the rewritten one (`toDeviceUrl`).
 */
import { serverHttpBase } from './shell/net';

/**
 * The origin that actually SERVES this app's paths, which is not always the
 * origin the UI is displayed from.
 *
 * On the web the two are the same and this returns `location.origin`, exactly
 * as before. Inside the desktop shell they are not: the UI is served by the
 * asset protocol (`tauri://localhost`), and that origin has no HTTP server
 * behind it at all — the data server is reached through the shell's cleartext
 * loopback proxy. So resolving `/api/media?path=…` against `location.origin`
 * there produced `tauri://localhost/api/media?path=…`: a URL the asset protocol
 * cannot answer, a webview that never leaves `about:blank`, and the white pane
 * of the report. `getMediaUrl` (lib/api.ts) had already learnt this for
 * `<img src>`; navigation had not.
 */
function servedOrigin(): string {
  const base = serverHttpBase();
  if (base) return base;
  return typeof window === 'undefined' ? '' : window.location.origin;
}

/** The address a pane stores. Local URLs stay as they were asked for. */
export function resolveBrowserNavigateUrl(raw: string): string {
  if (typeof window === 'undefined') return raw;

  // A local file does not arrive as `file://`: it arrives as
  // `/api/media?path=...`, to be resolved on OUR origin
  // (server/browser-local-file-url.ts). Here and not on the server because the
  // same app is served on different ports depending on who is looking: the
  // desktop shell's cleartext proxy, the TLS server, the host a phone on the
  // LAN sees. An absolute decided over there is right for exactly one of them.
  if (raw.startsWith('/api/media?path=')) {
    try {
      return new URL(raw, servedOrigin()).toString();
    } catch {
      return raw;
    }
  }

  return raw;
}

/**
 * The address THIS device's own engine opens: its <iframe>, or a new tab here.
 *
 * A remote web client cannot reach the server's localhost, so local URLs are
 * repointed at the host the client used. The result is right for this device
 * only: it is never stored in a pane nor sent to whoever loads the page (the
 * Mac's app, the server's browser), which reach the original address and would
 * get https on an http port at a host that means nothing there.
 */
export function toDeviceUrl(url: string): string {
  if (typeof window === 'undefined') return url;
  const here = window.location.hostname;
  // Local client (same machine as the server): localhost is reachable as it is.
  if (!here || here === 'localhost' || here === '127.0.0.1') return url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') return url;
    // A file of ours is served by the origin of this app, not by the loader's
    // loopback port (the desktop shell's proxy does not listen on the network).
    if (parsed.pathname === '/api/media') return `${servedOrigin()}${parsed.pathname}${parsed.search}`;
    parsed.hostname = here;
    parsed.protocol = window.location.protocol;
    return parsed.toString();
  } catch {
    return url; // not a parseable URL
  }
}

/**
 * The address a pane hands to WHOEVER LOADS THE PAGE, which is not always this
 * device: a phone drives the pane of the Mac's app, or the server's browser.
 *
 * A file resolved on the phone's own origin (`https://macbook:3333/api/media?…`)
 * is right only where the phone's session is. The Mac's pane has none for that
 * host and showed "device not paired" instead of the file. So a file of ours
 * leaves as the relative reference, and each loader resolves it on its own.
 */
export function toLoaderUrl(url: string): string {
  const origin = servedOrigin();
  return origin && url.startsWith(`${origin}/api/media?path=`) ? url.slice(origin.length) : url;
}

/**
 * Best-effort URL/search normalisation for the address bar.
 *
 * Full URLs (any `scheme://…`) and `about:` pass through untouched; a bare host
 * (`github.com`) gets `https://`; anything else (spaces, or no dot) becomes a
 * Google search. Shared by the address submit of the tab sheet
 * (`TabSheetBody`) and the native hook's `navigate()` so the two agree.
 *
 * The bug this closes: the toolbar's submit used to force `http://` onto ANY
 * scheme-less text, which (a) shadowed the search fallback — typing "come fare
 * la pasta" navigated to `http://come fare la pasta` (a broken load) instead of
 * searching — and (b) downgraded bare hosts to `http://` where a browser
 * defaults to `https://`.
 */
/**
 * L'indirizzo su cui NAVIGARE, dato quello che hai scritto nella barra.
 *
 * Il verso opposto di `displayUrl`, e la coppia va tenuta insieme: la barra
 * mostra `file:///Users/…/contratto.pdf`, quindi premere Invio su quella riga
 * deve riportare allo stesso documento invece di sbattere contro il divieto
 * su `file://`. Il file lo serviamo, come per l'agente — con la differenza che
 * qui a chiederlo sei tu, e infatti il percorso non ha bisogno di essere
 * "sicuro": ha bisogno di essere raggiungibile. Se il server non può servirlo
 * risponde 403 e il 403 si LEGGE, che è il punto di tutta questa storia.
 */
export function toNavigableUrl(input: string): string {
  const s = input.trim();
  const path = s.startsWith('file://')
    ? decodeURIComponent(s.slice('file://'.length).replace(/^localhost/, ''))
    : s.startsWith('/') ? s : null;
  if (path === null || !path.startsWith('/')) return normalizeUrl(s);
  const ref = `/api/media?path=${encodeURIComponent(path)}`;
  if (typeof window === 'undefined') return ref;
  try {
    return new URL(ref, servedOrigin()).toString();
  } catch {
    return ref;
  }
}

/**
 * L'indirizzo da MOSTRARE, che non è sempre quello su cui si naviga.
 *
 * Un file locale viaggia come `…/api/media?path=%2FUsers%2F…` perché è così che
 * lo si serve senza aprire `file://` a chi non è fidato. Ma quello è il
 * TRASPORTO: nella barra ci va il documento, `file:///Users/…/contratto.pdf`,
 * come mostra Chrome quando apre un PDF locale (l'indirizzo è il file, il
 * viewer interno non compare). Far leggere l'idraulica all'utente è un dettaglio
 * di implementazione che esce dallo schermo.
 *
 * Vale per l'assoluto e per il relativo: la stessa pane vede l'uno o l'altro a
 * seconda di chi l'ha navigata.
 */
export function displayUrl(raw: string): string {
  const i = raw.indexOf('/api/media?path=');
  if (i === -1) return raw;
  // Only when `/api/media` IS the route, not a query fragment of some other
  // site: `https://elsewhere.test/x?u=/api/media?path=…` is not ours.
  // The origin can be the server (`http://127.0.0.1:13333`) or the desktop
  // shell itself: `tauri://localhost` on macOS, `http://tauri.localhost` on
  // Windows and Linux. Read on 2026-09-04: the bar showed
  // `tauri://localhost/api/media?path=%2FUsers%2F…%2F<video>.mp4`
  // because only `http(s)` was accepted here.
  if (i > 0 && !/^(https?|tauri):\/\/[^/]+$/.test(raw.slice(0, i))) return raw;
  const path = raw.slice(i + '/api/media?path='.length).split('&')[0];
  try {
    const decoded = decodeURIComponent(path);
    return decoded.startsWith('/') ? `file://${decoded}` : raw;
  } catch {
    return raw;
  }
}

/**
 * The COMPACT URL, the one written on a tab or on a row of the history
 * list. It is Chrome's rule: `https://` is implied, `www.` is not
 * information, and the trailing slash of a root is noise. A different scheme
 * (`http://`, `file://`) is shown instead, because there the difference counts.
 *
 * It sits next to `displayUrl` and passes through it: whoever shows a URL must
 * first translate the transport into the document, then shorten it. Two
 * functions and not one because there are two questions: "which URL is it" and
 * "how do I write it in a small space".
 */
export function prettyUrl(raw: string): string {
  const shown = displayUrl(raw ?? '');
  if (!shown) return '';
  try {
    const u = new URL(shown);
    if (!u.hostname) return shown;
    const scheme = u.protocol === 'https:' ? '' : `${u.protocol}//`;
    // `host` and not `hostname`: the PORT is information, and in this app it is
    // the most important information a URL can carry. Half of the browser panes
    // here are looking at `localhost:3333` versus `localhost:5173`, and with no
    // port those two tabs become the same word.
    const host = u.host.replace(/^www\./, '');
    const rest = `${u.pathname === '/' ? '' : u.pathname}${u.search}${u.hash}`;
    return `${scheme}${host}${rest}`;
  } catch {
    // Not an absolute URL (`about:blank`, a half-typed search): it is shown
    // as it is. Inventing a scheme for it would be worse than the raw text.
    return shown;
  }
}


/**
 * Un host RAGGIUNGIBILE su internet non merita di viaggiare in chiaro.
 *
 * E' l'HTTPS-First di Chrome e di Safari: se scrivi `http://` su un sito
 * pubblico, il browser prova comunque prima la versione cifrata. Qui pero' non
 * si puo' copiare quel comportamento e basta, perche' la maggioranza assoluta
 * delle navigazioni di questa pane NON e' internet: sono server locali effimeri,
 * l'anteprima di un task su una porta alta, un dev server appena acceso. Nessuno
 * di quelli parla TLS, e alzarli a https non li rende sicuri: li spegne, e la
 * pane diventa bianca. Meglio nessuna promozione che una promozione che rompe
 * il caso frequente.
 *
 * Quindi si sale SOLO quando l'indirizzo e' plausibilmente pubblico, e si resta
 * fermi su tutto il resto:
 *  - il loopback in ogni sua forma (localhost, 127.0.0.0/8, ::1, 0.0.0.0, e i
 *    sottodomini *.localhost che risolvono comunque su questa macchina);
 *  - gli indirizzi privati di una LAN (10/8, 192.168/16, 172.16-31/12) e il
 *    link-local 169.254/16;
 *  - i nomi mDNS in `.local`, che sono la stessa rete di casa con un altro nome;
 *  - un host senza nemmeno un punto, che non e' un dominio ma la macchina della
 *    scrivania accanto;
 *  - una porta esplicita diversa da 80, che e' la firma di un dev server.
 *
 * Un `:80` scritto a mano invece sparisce insieme allo schema che lo
 * sottintendeva: portarselo dietro darebbe `https://sito.it:80`, cioe' TLS su
 * una porta in chiaro, che e' peggio del punto di partenza.
 */
export function httpsFirstUrl(url: string): string {
  if (!/^http:\/\//i.test(url)) return url;

  let host: string;
  let port: string;
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    // `port` e' vuota anche quando `:80` c'era scritto: e' la porta di default
    // di http, quindi il parser la toglie. Il che e' comodo, perche' l'unico
    // caso da escludere e' proprio la porta NON standard.
    port = u.port;
  } catch {
    return url;
  }

  if (!host || port !== '') return url;
  if (isLocalHostname(host)) return url;
  // Un nome senza punto non e' un dominio registrabile: e' un hostname di rete
  // locale, e non esiste una CA che gli firmi un certificato.
  if (!host.includes('.')) return url;

  const rest = url.slice('http://'.length).replace(/^([^/?#]*?):80(?=$|[/?#])/, '$1');
  return `https://${rest}`;
}

/** Vero per tutto cio' che non esce da questa macchina o da questa rete. */
function isLocalHostname(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '[::1]') return true;
  if (host === '0.0.0.0') return true;
  if (host.endsWith('.local')) return true;
  // 127.0.0.0/8 per intero, non solo 127.0.0.1: il loopback e' un blocco.
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  // 172.16.0.0/12, cioe' il secondo ottetto da 16 a 31 e non oltre: 172.32 e'
  // gia' internet pubblico.
  const m = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

/**
 * A reference to something this server holds, resolved against this origin.
 *
 * THE BUG THIS CLOSES. `browser-bridge.ts` deliberately persists a task's local
 * file as a RELATIVE reference, `/api/media?path=%2FUsers%2F...`, so the tab
 * survives a change of host. Nothing here knew that shape: the "looks like a
 * domain" test below sees a dot in `preview.png` and no space, so it produced
 * `https://` + `/api/media?...` = `https:///api/media?...`. WebKit collapses
 * the three slashes and **`api` becomes the hostname**. Measured: the pane
 * hangs on a DNS lookup for a host that does not exist and stays blank, while
 * the same path served properly answers 200.
 *
 * An absolute path is never a domain and never a search: it is this origin.
 */
function sameOriginPath(s: string, origin: string): string | null {
  if (!s.startsWith('/') || s.startsWith('//')) return null;
  // Without an origin (a worker, a test) the path is returned UNCHANGED. A
  // relative URL still navigates; inventing a host does not, and inventing one
  // is the whole defect.
  return origin ? `${origin}${s}` : s;
}

/**
 * Ports that only ever speak TLS. Nobody types a scheme in the bar, so a bare
 * `example.com:443` used to become `http://example.com:443`: plain http on the
 * TLS port, which the server rejects. The port says https even on a LAN address.
 */
const HTTPS_ONLY_PORTS = new Set(['443', '8443']);

function bareHostUrl(s: string): string {
  const asHttp = `http://${s}`;
  let port = '';
  try {
    port = new URL(asHttp).port;
  } catch {
    return httpsFirstUrl(asHttp);
  }
  if (!HTTPS_ONLY_PORTS.has(port)) return httpsFirstUrl(asHttp);
  // `new URL` keeps `:443` on an http URL (it is not http's default), so the
  // https form is rebuilt and lets the parser drop the default port.
  const u = new URL(`https://${s}`);
  return s.includes('/') || s.includes('?') || s.includes('#') ? u.href : u.href.replace(/\/$/, '');
}

export function normalizeUrl(input: string, origin = servedOrigin()): string {
  const s = input.trim();
  if (!s) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith('about:')) return httpsFirstUrl(s);
  const local = sameOriginPath(s, origin);
  if (local !== null) return local;
  // Looks like a domain (has a dot, no spaces): the same https-first rule as a
  // typed `http://`, so `.local`, a LAN address or a dev-server port stay on
  // http instead of being forced onto a TLS they do not speak.
  if (/^[^\s]+\.[^\s]+$/.test(s) && !s.includes(' ')) return bareHostUrl(s);
  return webSearchUrl(s);
}

/** A search even for what reads like a host: `server.ts` looked up is not a page. */
export function webSearchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query.trim())}`;
}
