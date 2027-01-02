/**
 * Dove vive il server di test, in UN posto solo.
 *
 * Prima l'indirizzo era un literal ripetuto: `const BASE = "http://localhost:13334"`
 * in 46 file, più la porta, la `DATA_DIR`, la home isolata e i socket ricopiati
 * a mano in `global-setup.ts`, in `scripts/start-test-server.sh` e dentro lo
 * spec che riavvia il server. Tre copie della stessa lista che erano già
 * divergenti (il riavvio di `terminal-session-resume` non passava `TOPICS_HOME`
 * né la radice dei dati dell'app, quindi il server ripartiva meno isolato di come era nato).
 *
 * Quel numero cablato è anche ciò che teneva la suite seriale. Far girare più
 * shard sulla stessa macchina significa più processi Playwright avviati
 * insieme, e con la porta fissa si contenderebbero lo stesso listener, lo
 * stesso file SQLite e lo stesso socket del PTY-bridge. Su CI il nightly se la
 * cava perché ogni shard ha un runner tutto suo
 * (`.github/workflows/e2e-nightly.yml`); in locale no.
 *
 * Con la porta presa da `E2E_PORT` ogni shard si porta il proprio server, la
 * propria `DATA_DIR` e i propri socket. Senza la variabile il checkout
 * principale resta identico a prima (13334 + `/tmp/topics-test-data`): il
 * singolo `npx playwright test` non cambia di una virgola.
 *
 * Un WORKTREE di dispatch, invece, non riceve più 13334 ma una porta derivata
 * dal path del checkout — vedi `worktree-port.ts` per il perché (in breve: due
 * run sulla stessa porta si ammazzano il server a vicenda, e l'ho pagato due
 * volte in rossi finti).
 */

import { existsSync, readFileSync, realpathSync, readdirSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { webkit } from "@playwright/test";
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../../../scripts/lib/bridge/session-token";
import { IS_WINDOWS, processRows } from "./platform";
import { defaultE2EPort, E2E_DEFAULT_PORT } from "./worktree-port";
import { pickE2EPort, portIsFreeNow } from "./port-pick";
import { TEST_RUN_ENV, newTestRunId } from "../../../scripts/stray-ai-bridges";

/**
 * Il checkout a cui appartiene QUESTO file — non `process.cwd()`, che cambia a
 * seconda della cartella da cui si lancia Playwright e renderebbe la porta
 * derivata instabile (porta diversa = `DATA_DIR` diversa = bundle da ricopiare).
 * `__dirname` è disponibile sia sotto Playwright (che transpila in CJS, e lo usa
 * già in `global-setup.ts`) sia sotto Bun.
 */
const CHECKOUT_ROOT = resolve(__dirname, "../../..");

/**
 * The port of THIS run, and where it came from.
 *
 * `E2E_PORT` explicit wins. A dispatch worktree gets the port derived from its
 * path. The main checkout prefers 13334 and keeps it only if it is free: when
 * another run of the same host holds it, this one moves to a free slot
 * (`port-pick.ts`) instead of colliding. The choice is written back to
 * `E2E_PORT` so Playwright's workers and the scripts the run starts read the
 * same number; `E2E_PORT_PICKED` tells them it was a choice, not a person's.
 */
function resolveE2EPort(): { port: number; origin: "env" | "worktree" | "default" | "picked" } {
  const given = process.env.E2E_PORT;
  if (given) return { port: Number(given), origin: process.env.E2E_PORT_PICKED === given ? "picked" : "env" };
  const derived = defaultE2EPort(CHECKOUT_ROOT, homedir());
  if (derived !== E2E_DEFAULT_PORT) return { port: derived, origin: "worktree" };
  const choice = pickE2EPort({
    preferred: E2E_DEFAULT_PORT,
    seed: `${process.pid}:${CHECKOUT_ROOT}:${Date.now()}`,
    isFree: portIsFreeNow,
  });
  // Write the choice back in BOTH cases: Playwright workers reload this module
  // while the run's own server already holds the preferred port, so without
  // E2E_PORT they would find it busy and move to another one.
  process.env.E2E_PORT = String(choice.port);
  if (choice.how === "preferred") return { port: choice.port, origin: "default" };
  process.env.E2E_PORT_PICKED = String(choice.port);
  return { port: choice.port, origin: "picked" };
}

const RESOLVED_PORT = resolveE2EPort();

export const E2E_PORT = RESOLVED_PORT.port;

/**
 * Da dove viene la porta. Serve al `global-setup` per DIRLO: una porta diversa
 * da 13334 senza spiegazione fa cercare a vuoto (`/tmp/topics-test-data` non si
 * aggiorna più, il server "non parte"), e la riga di log è la differenza fra
 * un'isolazione che si capisce e una che sembra un guasto.
 */
export const E2E_PORT_ORIGIN: "env" | "worktree" | "default" | "picked" = RESOLVED_PORT.origin;

export const E2E_BASE = `http://localhost:${E2E_PORT}`;

export const E2E_WS_BASE = `ws://localhost:${E2E_PORT}`;

/**
 * La porta «da fuori» del server di test.
 *
 * Serve perché il confinamento di un ospite NON è osservabile da loopback: la
 * rete anti-lockout della 080 fa proprietaria ogni richiesta locale, senza
 * chiedere credenziali. Un test che bussasse alla porta principale con il
 * biscotto di un ospite vedrebbe un proprietario, e passerebbe dicendo il
 * contrario di ciò che voleva dire.
 *
 * `+ 1000` e non `+ 1`: le porte principali occupano 13334 e 13500–13899
 * (`worktree-port.ts`), quindi un offset piccolo farebbe collidere il tunnel di
 * un worktree con la porta principale di un altro, e due suite in parallelo si
 * ammazzerebbero a vicenda per un motivo illeggibile.
 */
export function tunnelPortFor(port: number = E2E_PORT): number {
  return port + 1000;
}

/**
 * Where the test server looks for the usage hub. Nobody listens there unless
 * a spec starts its fake (`helpers/fake-hub.ts`): the server then finds no hub,
 * as on an installation without one, and never reaches the real :3360, which
 * holds real "waiting for you" items. `+ 2000` for the reason the tunnel takes
 * `+ 1000`: no collision with another checkout's main or tunnel port.
 */
export function hubPortFor(port: number = E2E_PORT): number {
  return port + 2000;
}

/** Where the test server finds a hosting provider's API: a port only a spec's fake listens on (+3000, free of the tunnel and the hub). */
export function providerApiPortFor(port: number = E2E_PORT): number {
  return port + 3000;
}

export const E2E_TUNNEL_BASE = `http://127.0.0.1:${tunnelPortFor(E2E_PORT)}`;
export const E2E_TUNNEL_WS_BASE = `ws://127.0.0.1:${tunnelPortFor(E2E_PORT)}`;

/**
 * The scratch ROOT, canonical: `/private/tmp` on macOS, `/tmp` on Linux.
 *
 * A FUNCTION and not a constant because a spec composes its paths at module
 * level, before anything is on disk, and only the root can be resolved that
 * early. `scripts/check-tmp-canonical.ts` is what keeps the literal from
 * coming back; `helpers/file-project.ts` builds `canonicalTmpDir()` on top.
 *
 * It lives HERE, next to the bench paths, because the bench root itself has to
 * obey the rule: see `dataDirForPort` below.
 */
export function canonicalTmpRoot(): string {
  // Windows has no `/tmp`, and `os.tmpdir()` is NOT the answer on POSIX: on
  // macOS it points at the per-user `/var/folders/...` sandbox, so reading it
  // here would move DATA_DIR away from the path `.gitignore`, the scripts and
  // muscle memory all point at. The rule below is therefore per platform, not
  // "the portable call everywhere".
  const root = IS_WINDOWS ? tmpdir() : "/tmp";
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}

/**
 * Dove vive lo stato del server di test per una data porta.
 *
 * La porta di default tiene il percorso storico: script, `.gitignore` e memoria
 * muscolare puntano lì, e uno shard singolo non deve cambiare nulla.
 *
 * CANONICAL ROOT, and it is the whole reason `canonicalTmpRoot` sits in this
 * file. `${APP_DATA_DIR}/workspace` hangs off this directory, so every project
 * created inside it is named by this string on BOTH sides of the bench — and
 * the server does not spell it the same way twice: a project reached by BARE
 * NAME keeps the raw path the workspace scan produced, while one reached by
 * ABSOLUTE PATH goes through `canonicalProjectPath` (server/routes/topics.ts,
 * `resolveProjectRef`). On macOS `/tmp` is a link to `/private/tmp`, so with a
 * raw root those two spellings disagree and the SAME folder answers under two
 * names: measured on PROJCMD-4, which asserted the binding of
 * `/tmp/…/workspace/e2e-test-proj-…` and got `/private/tmp/…` back, while
 * PROJCMD-1 and PROJCMD-3 (bare name) stayed green next to it. On the Linux
 * runner the two spellings are the same string, so CI never saw it.
 *
 * Resolving the root once removes the whole class from the bench instead of
 * teaching each spec which of its own paths the server will rewrite.
 */
export function dataDirForPort(port: number): string {
  const root = canonicalTmpRoot();
  // `join` and not a `/` template: on Windows the root is a drive path and the
  // mixed separator that came out of the template travelled into DATA_DIR, into
  // every path a spec compares against, and into the server's own canonical
  // spelling - three places that then disagreed on the same folder.
  return join(root, port === E2E_DEFAULT_PORT ? "topics-test-data" : `topics-test-data-${port}`);
}

/**
 * Dove sta la FOTOGRAFIA del bundle servita da quel server.
 *
 * Non è `public/` del repo: quella cartella è viva. `vite build --watch` la
 * svuota e la riscrive a ogni salvataggio nel client, e nella finestra in cui
 * `index.html` non c'è il server risponde "no such file or directory". L'app
 * non si carica e falliscono test a caso — nell'ultima run erano i terminali,
 * accusati di non renderizzare xterm mentre il problema era che non c'era la
 * pagina. `global-setup.ts` copia il bundle qui una volta e ci punta il server.
 */
export function publicDirForPort(port: number): string {
  return join(dataDirForPort(port), "public");
}

/**
 * The bench's own IPC endpoint for a bridge, per port.
 *
 * A Unix socket is a FILE and a Windows named pipe is not: `\\.\pipe\<name>` is
 * the only spelling `net.connect` accepts there, and a `/tmp/...sock` handed to
 * a Windows server fails with ENOENT, which the terminal route reads as "no
 * bridge" - terminals that simply never open. The server derives exactly this
 * shape when nothing overrides it (`getSocketPath` in server/routes/terminal.ts);
 * the bench has to speak the same dialect or its isolation is a broken pipe.
 */
function bridgeSocket(kind: "pty-bridge" | "ai-bridge", port: number): string {
  return IS_WINDOWS
    ? `\\\\.\\pipe\\topics-${kind}-e2e-${port}`
    : `/tmp/topics-${kind}-e2e-${port}.sock`;
}

/** La `DATA_DIR` di QUESTO processo — le spec la leggono per ispezionare i file scritti dal server. */
export const E2E_DATA_DIR = process.env.DATA_DIR || dataDirForPort(E2E_PORT);

/** La HOME isolata del server (`start-test-server.sh` la esporta, alcune spec ci seminano dentro). */
export const E2E_HOME = join(E2E_DATA_DIR, ".home");

/**
 * L'ambiente completo di un server di test.
 *
 * Unica fonte per chi lo avvia: `global-setup.ts` al boot della suite e
 * `terminal-session-resume.spec.ts` quando lo riavvia a metà test. Ogni voce
 * qui isola il server da QUALCOSA che, senza, andrebbe a toccare la macchina
 * vera — i commenti dicono cosa.
 */
/**
 * The Playwright browser cache as THIS process (real HOME) sees it.
 *
 * start-test-server.sh isolates HOME, and Playwright looks for its browsers
 * under the home directory, so a server booted without these variables looks
 * in an empty `<DATA_DIR>/.home/...` cache. The preview photo is taken by the
 * server's own WebKit (KANBAN-119), which has no CHROMIUM_PATH-style pin:
 * handing the real cache down as PLAYWRIGHT_BROWSERS_PATH is what makes it
 * findable. The executable sits at `<cache>/webkit-<rev>/<binary>` on every
 * platform. Returns "" if nothing found — the server surfaces a clear error
 * at first use.
 */
export function resolvePlaywrightBrowsersPath(): string {
  try {
    return dirname(dirname(webkit.executablePath()));
  } catch {
    return "";
  }
}

/**
 * Pin the server-side Chromium (BrowserService panes) to the
 * actually-installed binary: prefer the highest cached revision.
 * Returns "" if nothing found.
 */
export function resolveChromiumPath(): string {
  const cacheDir = join(homedir(), "Library/Caches/ms-playwright");
  if (!existsSync(cacheDir)) return "";
  try {
    const entries = readdirSync(cacheDir).filter((d) => d.startsWith("chromium-"));
    // Prefer the highest revision numerically (newer cache wins).
    entries.sort((a, b) => {
      const ax = parseInt(a.split("-")[1] || "0", 10);
      const bx = parseInt(b.split("-")[1] || "0", 10);
      return bx - ax;
    });
    for (const dir of entries) {
      const candidate = join(
        cacheDir,
        dir,
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      );
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* ignore */ }
  return "";
}

/**
 * The headless shell of the same Playwright build as `chrome`, or `chrome` itself
 * where that build is not on disk (macOS, Windows, a browser of the system).
 *
 * The test server drives its own Chromium, one per process of the suite: with
 * the full browser it weighed 290 MB against the 109 MB of the shell (PSS, two
 * servers, 24 spec files). The browser under test is already the shell.
 */
export function headlessShellOf(chrome: string): string {
  const build = /^(.*)\/chromium-(\d+)\/chrome-linux(64)?\/chrome$/.exec(chrome);
  if (!build) return chrome;
  const [, root, revision, x64] = build;
  const shell = join(
    root,
    `chromium_headless_shell-${revision}`,
    x64 ? "chrome-headless-shell-linux64/chrome-headless-shell" : "chrome-linux/headless_shell",
  );
  return existsSync(shell) ? shell : chrome;
}

export function testServerEnv(port: number = E2E_PORT): Record<string, string> {
  const dataDir = dataDirForPort(port);
  return {
    BUN_PORT: String(port),
    DATA_DIR: dataDir,
    // Specs seed many cards through the bare API (all born as automation) with
    // repeated titles on purpose: the ceiling on automatic cards must not merge them.
    TOPICS_AUTOMATION_GATE: "off",
    // The browser engines the server itself drives (server-side WebKit for
    // card previews, Chromium for BrowserService panes). These MUST live in
    // this single source: every launcher (global-setup at boot,
    // restartTestServer mid-suite, terminal-session-resume) spreads this
    // function, and start-test-server.sh isolates HOME — without them a
    // restarted server looks for browsers in an empty `<DATA_DIR>/.home`
    // cache and every preview screenshot fails (RECAPTURE-01 red only when
    // it runs after a restart in the same job).
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ||
      resolvePlaywrightBrowsersPath(),
    // Phase 30 plan 30-05: server's playwright-core ships an older
    // chromium manifest, but @playwright/test installs the current binary.
    // Pin to the actually-installed binary. Override via CHROMIUM_PATH env.
    // On Linux the server gets the headless shell of that build (headlessShellOf).
    CHROMIUM_PATH: headlessShellOf(process.env.CHROMIUM_PATH || resolveChromiumPath()),
    // TOPICS_HOME dedicata: il lock del daemon (`daemon-process.lock`) è per-home,
    // e quello vero ce l'ha il server di sviluppo.
    TOPICS_HOME: join(dataDir, ".topics-home"),
    // Workspace, media e sessioni dell'utente vero fuori dai piedi: SESSIONS_DIR
    // deriva da APP_DATA_DIR, quindi questa sola variabile copre entrambi.
    APP_DATA_DIR: join(dataDir, ".app-data"),
    // XDG inside the isolated HOME: in XDG precedence the variable wins over
    // HOME, and CI runners export both pointed at the real home — without these
    // two lines an XDG-respecting provider (muse: auth.json, model-catalog)
    // reads the real machine instead of the isolated stub. Measured on PR241:
    // muse never registered in CI while green on a Mac, where XDG is unset.
    XDG_CONFIG_HOME: join(dataDir, ".home", ".config"),
    XDG_DATA_HOME: join(dataDir, ".home", ".local", "share"),
    // Socket del PTY-bridge: senza, viene derivato dalla cwd — che il server di
    // test CONDIVIDE con quello di sviluppo — e il reconcile del test vedrebbe
    // le PTY Claude vive dello sviluppo come orfane, ammazzandole.
    TOPICS_PTY_SOCKET: bridgeSocket("pty-bridge", port),
    // Live terminals OUTSIDE Topics (lib/live-terminals): the test server
    // must neither see nor write into the user's real Terminal.app tabs and
    // tmux sessions. tmux gets a socket of its own, populated by the specs;
    // Terminal.app stays off, since its tabs offer no way to isolate them.
    TOPICS_TMUX_SOCKET: join(dataDir, "tmux.sock"),
    TOPICS_LIVE_TERMINAL_APP: "0",
    // Stessa storia per il broker stream-json.
    TOPICS_AI_BRIDGE_SOCKET: bridgeSocket("ai-bridge", port),
    // The broker as production runs it (`~/.topics-server-env` exports
    // TOPICS_AI_BRIDGE=1). For the CLI nothing changes outside Windows, where
    // the broker is already on by default; what it turns on is the native
    // runtime's detached turns (`providers/native/detached-turn.ts`), which
    // only an explicit 1 enables: without it the bench tested the in-process
    // path production no longer takes, and a restart cut every native turn
    // (restart-loses-nothing.spec.ts). Not on Windows: the broker talks over a
    // Unix socket there is none of.
    ...(process.platform === "win32" ? {} : { TOPICS_AI_BRIDGE: "1" }),
    // A bank daemon whose server died gives up after 60s, not the 90s meant for
    // a production restart. The teardown stops it anyway; this covers a run
    // killed before its teardown. It must outlast a restart: chat-join-mid-turn
    // keeps a claude turn alive across restartTestServer, which allows the
    // server 45s to come back, plus the monitor's 5s tick.
    TOPICS_AI_BRIDGE_ORPHAN_GRACE_MS: "60000",
    // Every ai-bridge daemon this server starts inherits it, and the teardown
    // finds the run's leftovers by it (scripts/stray-ai-bridges.ts). The first
    // call writes it; the workers inherit it, so a restarted server shares it.
    [TEST_RUN_ENV]: (process.env[TEST_RUN_ENV] ??= newTestRunId()),
    // Il bundle servito è la fotografia fatta dal globalSetup, non `public/` del
    // repo: vedi publicDirForPort qui sopra.
    TOPICS_PUBLIC_DIR: publicDirForPort(port),
    // The test server never reads the login Keychain. Its HOME is isolated,
    // but the Keychain ignores HOME: a native-runtime turn would pick up the
    // real Claude token (and might rotate it) instead of the fake credential
    // file a spec puts in the isolated home (`helpers/fake-anthropic-api.ts`).
    TOPICS_CREDENTIALS_KEYCHAIN: "0",
    // Nor does it inherit the developer's API address. A shell started from
    // Claude Code carries `ANTHROPIC_BASE_URL` (on this Mac the account
    // switcher on :3336), and the variable wins over the isolated home's
    // `settings.json` (`server/providers/native/base-url.ts`): measured on
    // 2026-10-04, a native-runtime spec meant for a fake API got a real
    // model's answer through the switcher. Empty reads as unset there.
    ANTHROPIC_BASE_URL: "",
    NO_TLS: "1",
    // Arma le route di reset (`/api/test/checkpoint`, `/api/test/reset`). Sono
    // distruttive per costruzione — svuotano ogni tabella — quindi esistono solo
    // dove questa variabile c'è: vedi server/routes/e2e.ts.
    TOPICS_E2E: "1",
    // L'ascoltatore «da fuori»: ciò che entra di qui non è locale per
    // definizione, ed è l'unico modo di provare il confinamento com'è in
    // produzione invece che con una scorciatoia buona solo per i test.
    TOPICS_TUNNEL_PORT: String(tunnelPortFor(port)),
    // The usage hub: a port only a spec's fake listens on (see hubPortFor).
    TOPICS_HUB_URL: `http://127.0.0.1:${hubPortFor(port)}`,
    // The Claude proxy's account log: the same fake answers its paths too.
    TOPICS_SWITCHBOARD_URL: `http://127.0.0.1:${hubPortFor(port)}`,
    // The hosting provider's API (cost, location): never the real one.
    TOPICS_HETZNER_API_URL: `http://127.0.0.1:${providerApiPortFor(port)}`,
  };
}

/**
 * The credential the agent and terminal routes accept (server/lib/agent-auth.ts):
 * the daemon token the test server writes at boot into its own TOPICS_HOME
 * (`<dataDir>/.topics-home`, the same folder `testServerEnv` gives it). Read on
 * every call, because a restarted server writes a new one. Before the server
 * is up there is no file, and the header is left out.
 */
export function daemonAuthHeaders(port: number = E2E_PORT): Record<string, string> {
  try {
    const state = JSON.parse(readFileSync(join(dataDirForPort(port), ".topics-home", "daemon-state.json"), "utf8"));
    return typeof state?.token === "string" ? { "x-daemon-token": state.token } : {};
  } catch {
    return {};
  }
}

/**
 * The header a session's own bridge sends on `/api/sessions/:key/...`
 * (scripts/lib/bridge/session-token.ts): a spec that plays the agent of `sessionKey`
 * signs as that session, not as an anonymous caller. Minted from the signing
 * key in the test server's TOPICS_HOME, which the server creates at first use.
 */
export function sessionTokenHeaders(sessionKey: string, port: number = E2E_PORT): Record<string, string> {
  return { [SESSION_TOKEN_HEADER]: mintSessionToken(join(dataDirForPort(port), ".topics-home"), sessionKey) };
}

/**
 * I PID discendenti da `root`, ricostruiti dalla tabella ppid.
 *
 * Serve alla pulizia dei browser: uno è NOSTRO se discende da questo runner.
 * Prima ci si basava su una fotografia dei Chromium vivi al boot, ammazzando
 * tutto ciò che non era nella foto. Regge finché la suite gira da sola, ma con
 * più shard in parallelo lo shard che finisce per primo ammazzerebbe i browser
 * degli altri: sono partiti DOPO la sua fotografia, quindi per lui sono
 * "orfani". L'albero dei processi non ha questa ambiguità.
 */
export function descendantsOf(root: number): Set<string> {
  const children = new Map<string, string[]>();
  for (const { pid, ppid } of processRows()) {
    if (!pid || !ppid) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)!.push(pid);
  }
  const out = new Set<string>();
  const queue = [String(root)];
  while (queue.length) {
    for (const child of children.get(queue.pop()!) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}
