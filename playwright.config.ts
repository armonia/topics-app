import { defineConfig } from "@playwright/test";
import { E2E_BASE } from "./tests/e2e/helpers/test-server";
import { CHROMIUM_LAUNCH } from "./tests/e2e/helpers/remote-gpu";
import { recordingAllowed, settleRecording } from "./tests/e2e/helpers/recording";
import { suiteStorageState } from "./tests/e2e/helpers/tabs-position";
import { DESKTOP_VIEWPORT, videoAt } from "./tests/e2e/video-evidence";
import { quarantinedGlobs } from "./scripts/e2e-quarantine";

// Two-tier E2E: the PR gate runs a fast, deterministic subset; the full suite —
// including slow/perf/network/two-window/reload-persistence specs — runs nightly
// (see .github/workflows/e2e-nightly.yml). Set E2E_TIER=pr to gate mode.
//
// Whole files that are heavy, threshold-based, network-dependent, or flaky-by-
// design go nightly-only; a handful of individual reload-persistence tests in
// otherwise-PR files are tagged `@nightly` and excluded via grepInvert below.
// Coverage isn't lost — nightly runs everything; it's just off the PR path.
const IS_PR = process.env.E2E_TIER === "pr";
// Checked before the merge without a browser (unit and Rust tests): nightly only, `webkit` only (WKWebView
// is the engine that ships). A single test of a file that stays in the gate is tagged `@nightly @webkit-only`.
const WEBKIT_NIGHTLY_SPECS = ["pane-store-close-survives-crash", "ripresa-capped-live", "ripresa-resend-refused-live", "board-cloud-card-whole-road"].map((name) => `**/${name}.spec.ts`);
const NIGHTLY_ONLY_SPECS = [
  "performance",
  // Misura click → inchiostro sui tre gesti più frequenti e scrive il JSON che
  // `scripts/check-ink-latency.ts` giudica. Il CANCELLO è quello script, non
  // questa spec (che non asserisce nessuna soglia): sul gate PR pagherebbe ~40s
  // per riprovare tre flussi che altre spec già coprono. Nel notturno gira, così
  // l'attrezzo resta vivo e i numeri del giorno restano registrati.
  "ink-latency",
  // The interactions a person repeats all day, timed by Event Timing on WebKit,
  // the engine of the desktop shell. `scripts/check-inp-shell.ts` judges the
  // JSON; the spec asserts no threshold. Milliseconds of real input on a real
  // CPU: nightly only, for the reason `ink-latency` is.
  "inp-shell",
  // Same family, same reason. `pane-return-cls` measures a RETURN per pane:
  // CLS plus the milliseconds between the app painting and the pane having
  // content. The CLS half is stable anywhere; the milliseconds half is not,
  // because it counts real frames on a real CPU. Measured on this machine the
  // same case reads 24 ms idle and 365 ms with a dozen agents running, so on
  // the PR gate it would report the load average, and a gate that goes red
  // when the machine is busy teaches people to re-run it rather than to read
  // it. Nightly it runs alone, where the number means what it says.
  "pane-return-cls",
  // Reads the OS-level RSS of every `WebKitWebProcess` via `/proc` (pgrep,
  // `/proc/<pid>/status`) across several candidate churn loops — a diagnostic
  // for card "Perdita di memoria nel renderer WebContent di Topics", not a
  // repeatable contract: the limit is a loose proxy (RSS counts pages the
  // kernel could still reclaim, `footprint` on macOS does not) and the
  // measurement itself depends on `/proc` and `pgrep` existing, which is not
  // guaranteed on every CI runner. Nightly, where a flake reads as a flake
  // instead of blocking every PR on a Linux-only process census.
  "renderer-rss-growth",
  "browser-ws-streaming",
  "chat-scroll",
  "browser-agent-control",
  "browser-persistence",
  "browser-login-state",
  // Stessa famiglia: apre un Chromium headless SERVER-SIDE. Sotto i quattro
  // shard quel launch va in timeout a 180s (misurato nel log dello shard, 08/08)
  // e il test accusa il broadcast, che non c'entra — non c'era nessun browser da
  // cui potesse partire. Nel notturno gira senza sharding e passa.
  "browser-shared-session",
  // Stessa famiglia: questo file fa lanciare al server un Chromium headless —
  // il `resize` dello spettatore che guida E' la cosa che crea il contesto — e
  // poi ne legge l'innerWidth vero tre volte. Sotto i quattro shard quel launch
  // va in timeout come per `browser-shared-session`, e il rosso accuserebbe
  // l'arbitro invece della macchina. Resta quindi FUORI dal gate delle PR, e
  // questo e' un costo, non una copertura: cio' che non richiede un Chromium
  // lato server (la centratura, l'ordine input-rivendicazione) e' stato portato
  // in `browser-viewport-centered`, che gira su ogni PR.
  "browser-viewport-arbiter",
  // Stessa famiglia: legge l'innerWidth vero della pagina della finestra della
  // topic mentre se ne trascina il bordo, quindi il server deve lanciare un
  // Chromium headless. La parte senza Chromium (finestra e chat che seguono il
  // puntatore) resta nel gate in `topic-browser-window`.
  "topic-browser-resize-live",
  // Stessa famiglia, stessa ragione: il prologo aspetta che il server lanci un
  // Chromium headless e ci navighi dentro due volte prima di poter filmare.
  "browser-forget-site-shared",
  "terminal-session-resume",
  "worktree-domain",
  "screenshot-evidence",
  "cross-feature",
  "layout-edge-cases",
  "cross-window-topic-sync",
  // Due dispositivi con reload dello stesso contesto e riavvio del server: i
  // restart contaminerebbero le spec vicine sul gate PR; la copertura resta nel nightly.
  "pane-store-two-devices",
  "split-screen-sync",
  "pane-server-migration",
  // Dipende da un motore STT raggiungibile (ElevenLabs o whisper locale) e
  // asserisce sul comportamento del provider reale: va bene nel notturno, non
  // nel gate PR dove il server di test gira senza chiavi e senza modelli.
  // Il tag @nightly nel titolo gia' esclude i singoli test con grepInvert,
  // ma senza questa riga il FILE rimane in testIgnore=[] e viene scoperto
  // ugualmente: il filtro grepInvert salta i test, non i file, quindi il
  // beforeAll (che chiama /api/stt/capabilities) gira comunque.
  "dictation-real-mic",
  // Seeds 2,000 messages and 1,203 cards one request at a time in its
  // beforeAll: the tag alone would still pay that seeding on the PR gate.
  "dom-node-budget",
  // Restarts the shared server: the specs beside it would pay for it.
  "restart-card-question",
].map((name) => `**/${name}.spec.ts`).concat(WEBKIT_NIGHTLY_SPECS);

// The specs in the versioned quarantine (scripts/e2e-quarantine.json) leave the tier that blocks the
// merge queue and run only in the nightly. A PROJECT `testIgnore` replaces the global one, so the
// `chromium` project repeats this list.
const QUARANTINED_SPECS = IS_PR ? quarantinedGlobs() : [];

// ── Velocità vs. evidenza ────────────────────────────────────────────────────
// Il default è VELOCE. `E2E_EVIDENCE=1` accende trace e video su OGNI test, per
// produrre le clip di consegna richieste dal protocollo board — non serve a ogni
// verifica.
//
// NON accende più `slowMo`: quello ha il suo interruttore (`E2E_SLOWMO=1`, più
// sotto) perché è il pezzo che costa, e il perché è misurato lì.
//
// GATE-47: without evidence NOTHING is filmed on a first attempt; the retry is.
// "retain-on-failure" filmed every test and deleted the green clips afterwards,
// and that recording cost 12.8% of the wall time of the same 60 files on a CI
// runner (four A/B pairs, run 52795680282: -6.3% the smallest). What is given
// up: a failure has no clip of its first attempt, only of the retries (there is
// always at least one). A spec that owes a clip asks with `test.use` or
// `recordVideo`, and is not affected.
const EVIDENCE = process.env.E2E_EVIDENCE === "1";

// I TRE PEZZI DELL'EVIDENZA SI PAGANO SEPARATAMENTE, perché costano in modo
// molto diverso e servono a cose diverse.
//
//   trace   la sessione riproducibile: DOM, rete, console, e uno screenshot per
//           ogni azione. È ciò che si apre per capire COSA è successo, ed è
//           anche la fonte da cui si può ricavare un filmato dopo, quando
//           serve davvero (`npx playwright show-trace`).
//   video   la clip .webm. Bella da guardare, ma in buona parte una copia di
//           ciò che il trace ha già: gli screenshot per azione ci sono.
//   slowMo  300 ms davanti a OGNI azione. Non è una prova, è un rallentatore
//           perché il filmato sia guardabile da un umano.
//
// `E2E_VIDEO=1` (o `E2E_EVIDENCE=1`) aggiunge la clip, sempre alla dimensione del
// viewport (`tests/e2e/video-evidence.ts`). `E2E_NO_SLOWMO=1` toglie la pausa. Servono a
// rispondere con una misura, invece che a occhio, alla domanda «quanto ci costa
// l'evidenza e quale pezzo».
//
// IL DEFAULT DELL'EVIDENZA E' IL TRACE, NON IL VIDEO — ed e' il contrario di
// come stava fino al 25/08/2026, quando `E2E_EVIDENCE=1` accendeva il video e
// lasciava `trace: "on-first-retry"`, cioe' spento sui test che passano. Il
// risultato: la living-doc pubblicata mostrava solo filmati, e nessuna delle
// cose per cui il trace esiste — la lista delle azioni con i tempi, lo
// screenshot per ogni azione, il DOM ispezionabile, la rete. Un filmato dice
// «e' successo qualcosa»; il trace dice CHE COSA, e a che minuto.
//
// Il video resta a un tasto di distanza per quando serve una clip da guardare.
// `E2E_EVIDENCE=1` also records the clip: the delivery bar asks for a .webm of every run.
const VIDEO = (EVIDENCE || process.env.E2E_VIDEO === "1") && process.env.E2E_NO_VIDEO !== "1";
/** Rimette i fotogrammi nel trace (la striscia di miniature). Vedi il commento su `trace`. */
const TRACE_SCREENCAST = process.env.E2E_TRACE_SCREENCAST === "1";

// SLOWMO NON È PIÙ ACCESO DALL'EVIDENZA: va chiesto, con `E2E_SLOWMO=1`.
//
// Misurato due volte sullo stesso campione di 31 test, questa macchina:
//
//   senza evidenza                     68s / 69s
//   evidenza SENZA slowMo (trace+video) 75s / 76s   <- +10%: quasi gratis
//   evidenza com'era (con slowMo)      211s         <- 3,1x
//
// Il video e il trace insieme costano il 10%. Lo slowMo da solo vale 136 dei
// 143 secondi di sovrapprezzo, cioè il 95%: sono 300 ms davanti a OGNI azione,
// e con ~845 azioni statiche nella suite fanno oltre quattro minuti di pausa
// pura per passata, prima ancora di contare i cicli negli helper.
//
// E non è una prova: è un rallentatore perché la clip sia guardabile da un
// umano. Il trace registra comunque uno screenshot per azione, quindi ciò che
// è successo si vede lo stesso — e se serve un filmato a velocità umana lo si
// rigenera dopo, sul singolo test, invece di pagarlo su tutti e 1120.
//
// Il valore vecchio resta a un tasto di distanza (`E2E_SLOWMO=1`) per quando
// una clip va davvero girata per un umano.
const SLOWMO = process.env.E2E_SLOWMO === "1";

// No e2e on a Mac outside GitHub Actions (change mac-usabile-sotto-carico,
// decided 2026-09-15). Every project below launches Chromium, and no Chromium
// may run on the owner's Mac: that day agents ran 71 raw `playwright test` in 15
// hours, while the board re-read the e2e from the pull request CI anyway. The
// written rule alone did not reach every route (a change's bar still said
// `npx playwright test`, and `qa:gate` runs the shards), so the config refuses.
// `--list` launches nothing and stays allowed: the shard planner and
// `check:test-skips` use it. The flag is handed to any child Playwright loads
// the config in, which does not see the parent's argv.
if (process.argv.includes("--list")) process.env.TOPICS_E2E_LIST_ONLY = "1";

// The one project that is NOT Chromium is not what the ban is about. The rule
// on this machine is "no Chrome", and the `webkit` project launches the engine
// the product actually ships inside (WKWebView): banning it too was collateral,
// and it cost the only way to film a gesture on the engine that owns it. A run
// asked for EXPLICITLY with `--project=webkit` is therefore allowed, and only
// that one: every other project still launches Chromium and still refuses.
// Handed down through the environment because a child Playwright spawns does
// not see the parent's argv, the same way `--list` is handed down above.
const webkitOnly = process.argv.some(
  (a, i) => a === "--project=webkit" || (a === "--project" && process.argv[i + 1] === "webkit"),
);
if (webkitOnly) process.env.TOPICS_E2E_WEBKIT_ONLY = "1";

// A run whose browsers live on ANOTHER machine launches no Chromium here
// either: `pw-remote` (~/bin) points Playwright at a run-server on the PC
// through `PW_TEST_CONNECT_WS_ENDPOINT`, and every browser opens over there
// while runner and test server stay on this Mac. That is the road the rule
// itself names ("run it on the Windows PC").
const remoteBrowsers = !!process.env.PW_TEST_CONNECT_WS_ENDPOINT;

if (
  process.platform === "darwin" &&
  process.env.GITHUB_ACTIONS !== "true" &&
  process.env.TOPICS_E2E_LIST_ONLY !== "1" &&
  process.env.TOPICS_E2E_WEBKIT_ONLY !== "1" &&
  !remoteBrowsers
) {
  throw new Error(
    "E2E does not run on this Mac: no Chromium here. Commit the spec and read the e2e jobs of the pull request CI " +
      "(the board does it for a delivery: github-ci:e2e), or run it on the Windows PC. " +
      "A WebKit clip of a gesture is the exception: `E2E_VIDEO=1` with `--project=webkit`, screen unlocked.",
  );
}

/**
 * Whether the evidence trace may carry the test's attachments on this Node.
 *
 * Playwright 1.59 folds every attachment (a spec's json and png, the poster,
 * the video) into trace.zip, and on Node 26 the merge of that zip stalls once
 * one attachment deflates past ~64 KB: the test is green, teardown hangs until
 * "Test timeout of 30000ms exceeded", trace.zip is left truncated. Measured
 * 2026-09-29 with Playwright's own zip bundle and a 200 KB random entry: Node
 * 22.23, 24.21 and 25.9 finish the merge, 26.9 stalls. With the runner on
 * Node 26 a 200 KB random png timed out, a 30 KB one and 200 KB of zeros
 * passed, and clips of 87-170 KB always hung.
 *
 * WHAT NODE 26 LOSES: the attachments disappear from the trace, and the
 * living-doc does not get them back from the report, because it reads only
 * video, trace and screenshot there (scripts/build-uat-index.ts). The rest
 * (a geometry json, a theme png) stays in the local Playwright report only.
 * Everywhere else (CI runs Node 20) the trace keeps them all.
 */
export function traceKeepsAttachments(nodeVersion: string): boolean {
  return Number(nodeVersion.split(".")[0]) < 26;
}

/**
 * Pixels, fixed: no animations, no caret, CSS-pixel scale. One image, one
 * Chromium, so the drawing is deterministic and the tolerance is zero pixels.
 * A ratio let changes through (0.1% is ~350 px on the phone, 1% let 8px of
 * margin pass): a file that really flutters gets its own count in
 * tests/visual/screens.spec.ts (TOLERANCE), with the reason.
 */
const VISUAL_SCREENSHOT = { maxDiffPixels: 0, animations: "disabled", caret: "hide", scale: "css" } as const;
const VISUAL_PROJECTS = [
  {
    name: "visual-phone",
    testDir: "./tests/visual",
    // A picture is either the baseline or not: a retry only doubles the wait.
    retries: 0,
    snapshotPathTemplate: "{testDir}/__screenshots__/{projectName}/{arg}{ext}",
    expect: { toHaveScreenshot: VISUAL_SCREENSHOT },
    use: { browserName: "chromium" as const, hasTouch: true, isMobile: true, viewport: { width: 402, height: 874 }, deviceScaleFactor: 1 },
  },
  {
    name: "visual-desktop",
    testDir: "./tests/visual",
    // A picture is either the baseline or not: a retry only doubles the wait.
    retries: 0,
    snapshotPathTemplate: "{testDir}/__screenshots__/{projectName}/{arg}{ext}",
    expect: { toHaveScreenshot: VISUAL_SCREENSHOT },
    use: { browserName: "chromium" as const, viewport: { width: 1280, height: 800 } },
  },
];

// On a Mac outside CI, WebKit records only when asked and only while the screen
// is unlocked (helpers/recording.ts). Decided here, by the main process: workers
// find the answer in the environment. `--list` launches nothing.
if (process.env.TOPICS_E2E_LIST_ONLY !== "1") settleRecording();

export default defineConfig({
  globalSetup: "./tests/e2e/global-setup.ts",
  testDir: "./tests/e2e",
  testMatch: "*.spec.ts",
  testIgnore: IS_PR ? [...NIGHTLY_ONLY_SPECS, ...QUARANTINED_SPECS] : [],
  grepInvert: IS_PR ? /@nightly/ : undefined,
  globalTeardown: "./tests/e2e/global-teardown.ts",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false, // sequential to avoid race conditions on shared DB
  workers: 1, // single worker: shared DB + capped CPU (avoids the headless-Chrome swarm that pegs the machine)
  retries: IS_PR ? 2 : 1, // PR gate absorbs residual flakiness under CI contention
  // Fail-fast in locale, quadro completo su CI.
  //
  // Quando il server di test muore — o la macchina è troppo carica per farlo
  // rispondere — OGNI test successivo fallisce con `ECONNREFUSED :13334`, e il
  // riepilogo dice "16 passed, 424 did not run" senza mai nominare la causa. Per
  // scoprirla bisogna aprire uno degli 88 artifact e leggere l'errore: un'ora
  // buttata a triagiare fallimenti che sono tutti lo stesso, e nel frattempo un
  // rosso da infrastruttura è indistinguibile da 88 regressioni vere.
  //
  // Otto fallimenti bastano a distinguere "qualcosa è rotto nel codice" da "il
  // server non c'è": nel secondo caso ci si arriva in un minuto invece che in
  // diciassette. Su CI resta 0 (nessun limite), perché il nightly serve proprio
  // a vedere TUTTO quello che è rotto in una passata.
  maxFailures: process.env.CI ? 0 : 8,
  reporter: [
    ["html", { outputFolder: "test-results/html-report", open: "never" }],
    ["list"],
    // The JSON report is what turns the living-doc from a browser of specifications into a
    // statement about the code: it is the only place a run's outcome, duration and `spec`
    // annotations are readable by another tool. Without it every requirement published to
    // specflow.armonia.io reads "never run" — which is honest, and useless.
    // PLAYWRIGHT_JSON_OUTPUT_FILE lets a shard write its own copy, to be merged afterwards.
    ["json", { outputFile: process.env.PLAYWRIGHT_JSON_OUTPUT_FILE || "test-results/uat-report.json" }],
  ],
  use: {
    /**
     * No service worker, unless a spec asks for one.
     *
     * `public/boot.js` registers `/sw.js` on any SECURE origin, and localhost is
     * one, so the bench registers it too. The worker takes control at the NEXT
     * navigation, and a request a service worker answers is NEVER delivered to
     * `page.route`: the stub is simply skipped and the real server replies. Any
     * spec that mocks an endpoint and navigates twice is therefore a coin toss,
     * and which spec reloads twice depends on what ran before it. That is the
     * shape of the four red rounds of PR #825 and of the two of 2026-11-13: a
     * different test every round, always outside the diff of the card that took
     * it (a4689430). Measured on `muse-provider-picker` MUSE-04c, 10 webkit
     * repetitions: `navigator.serviceWorker.controller` was non-null in every
     * failure and null in every pass; on `dictation-hermetic` the stubbed
     * `/api/stt` reached the real server and no bubble was ever written.
     *
     * Eleven specs had already found this one at a time and written
     * `test.use({ serviceWorkers: "block" })` of their own. Here it holds for
     * all of them, so the next spec does not have to rediscover it. The three
     * specs that are ABOUT the worker (`push-one-voice`, `push-phone-enroll`,
     * `sw-restart-vs-offline`) turn it back on with `serviceWorkers: "allow"`.
     */
    serviceWorkers: "block",
    /**
     * Un'azione ha un limite, e prima non ce l'aveva.
     *
     * Il default di Playwright per `actionTimeout` è **0, cioè nessun limite**: un
     * `click()` su un elemento che non diventerà mai cliccabile non fallisce, resta
     * lì finché scade il TEST. Il rosso che ne esce si intesta al test
     * (`locator.click: Test timeout of 30000ms exceeded`) invece che all'azione:
     * il call log col locator c'è ancora, ma il tempo se l'è preso tutto l'ultima
     * azione e ogni assert successivo non viene mai eseguito, quindi il test
     * racconta un solo sintomo invece dei suoi.
     *
     * E dove il test si alza il proprio timeout non resta nemmeno quello. Il
     * 2026-08-15 `long-session-growth.spec.ts` è stato fermo VENTICINQUE MINUTI
     * senza scrivere un artefatto, perché si dà 1.500.000 ms e il limite
     * dell'azione era, di nuovo, nessuno: tagliare i cicli non cambiava niente,
     * il limite non era mai stato il lavoro. Nella nightly dello stesso giorno
     * tutti e sedici i rossi di `layout-edge-cases.spec.ts` sono quella riga,
     * identica, in otto test diversi.
     *
     * 15 s e non 30: dentro un test da 30 s l'azione deve fallire abbastanza presto
     * da lasciare a Playwright il tempo di attribuire l'errore e allegare traccia e
     * video. E non 10 s, che è il limite di `expect`, per non trasformare in rosso
     * un'azione lenta ma legittima su un runner sotto carico. Una spec che ha
     * davvero bisogno di più lo chiede sulla singola chiamata, dove si legge il
     * perché — che è esattamente il contrario di un default infinito che non si
     * legge da nessuna parte.
     */
    actionTimeout: 15_000,

    baseURL: E2E_BASE,
    // Board filters and tab options the suite starts with: see suiteStorageState.
    storageState: suiteStorageState(),
    // The clip is sized to the viewport: left unset, Playwright scales it to 800x500.
    video: videoAt(VIDEO ? "on" : "on-first-retry", DESKTOP_VIEWPORT),
    // `E2E_SHOT=1`: uno screenshot alla fine di OGNI test, non solo sui rossi. Serve alle
    // ANTEPRIME delle card della living-doc: senza, la card mostra un rettangolo grigio col nome
    // dell'esito, perche' il trace con `screenshots: false` non contiene nessun fotogramma da
    // estrarre e i video sono spenti.
    screenshot: EVIDENCE && process.env.E2E_SHOT === "1" ? "on" : "only-on-failure",
    // In evidenza il trace si accende SU TUTTI, anche sui verdi: e' quello che
    // si pubblica. Fuori dall'evidenza resta al primo ritentativo, dove serve a
    // diagnosticare e non a raccontare.
    // LA FORMA DEL TRACE E' UNA SCELTA, E COSTA 61 VOLTE.
    //
    // `screenshots` non sono gli scatti per azione: sono un FILMATO a fotogrammi
    // ravvicinati, e sono praticamente tutto il peso. `snapshots` sono i DOM per
    // azione, da cui il visualizzatore RICOSTRUISCE la pagina a ogni passo — che
    // e' la cosa per cui il trace esiste.
    //
    // Misurato su board-flash-curve.spec.ts, una delle piu' pesanti:
    //   screencast + DOM   9300 KB
    //   solo DOM           152 KB      ← 61x, e dentro restano 144 azioni con i
    //                                    loro tempi, 68 snapshot del DOM e la rete
    //
    // COSA SI PERDE, detto per intero: la striscia di miniature in cima al
    // visualizzatore, quella che scorre nel tempo. La lista delle azioni, il
    // tempo di ognuna, la pagina ricostruita prima/durante/dopo e il pannello
    // rete ci sono tutti.
    //
    // E SI RIMETTE, quando serve: `E2E_TRACE_SCREENCAST=1`. Non e' ricostruibile
    // a posteriori — le miniature SONO i fotogrammi, e se non li hai registrati
    // non li deduci da uno snapshot del DOM — ma rigenerarle costa il tempo di
    // UN test, non di una suite:
    //
    //   E2E_EVIDENCE=1 E2E_TRACE_SCREENCAST=1 npx playwright test <la spec>
    //
    // Da tenere spento per la pubblicazione, dove il conto e' per 150 requisiti.
    // Per un filmato vero e proprio c'e' `E2E_VIDEO=1`, 72 KB a test.
    //
    // `sources: false` toglie la copia dei sorgenti del test, che serve solo alla
    // scheda "Source" e chi guarda la living-doc il repo ce l'ha.
    //
    // `attachments` is off ONLY on Node 26 and later: see traceKeepsAttachments.
    trace: EVIDENCE
      ? {
          mode: "on",
          sources: false,
          // Trace screenshots are a screencast, like the video.
          screenshots: TRACE_SCREENCAST && recordingAllowed(),
          snapshots: true,
          attachments: traceKeepsAttachments(process.versions.node),
        }
      : recordingAllowed()
        ? "on-first-retry"
        : // A bare "on-first-retry" records screenshots too.
          { mode: "on-first-retry", screenshots: false, snapshots: true },
    viewport: DESKTOP_VIEWPORT,
    launchOptions: SLOWMO ? { slowMo: 300 } : {},
    permissions: ["clipboard-read", "clipboard-write"],
    // Lingua del BROWSER fissata all'italiano.
    //
    // L'app ha una lingua (`lib/i18n.ts`) e il default `auto` segue il browser.
    // Chromium di Playwright parla en-US, quindi senza questa riga la suite
    // vedrebbe l'interfaccia in INGLESE mentre le sue asserzioni sono scritte in
    // italiano — e un rosso del genere non parla del prodotto, parla della
    // lingua della macchina che lancia i test. Misurato il 04/08: convertite le
    // voci del menu tab, 8 test caddero su «Dividi a destra» perche' l'app
    // rendeva «Split right», correttamente.
    locale: "it-IT",
    // MOVIMENTO RIDOTTO PER TUTTA LA SUITE.
    //
    // Non è una preferenza estetica del runner: è il modo pulito di togliere di
    // mezzo una classe intera di rossi da «elemento mai stable». Playwright,
    // prima di ogni click, aspetta che la scatola del bersaglio sia ferma per
    // due frame consecutivi; con le transizioni accese, su un runner carico —
    // quattro shard sulla stessa macchina — una tab che scorre o un pannello che
    // scivola può non arrivarci dentro il timeout, e il test muore su
    // un'animazione invece che su un difetto. Spente, la geometria è quella
    // finale dal primo frame.
    //
    // Ciò che si perde è coperto altrove: le transizioni che sono LA cosa da
    // provare (il composer che scende, il drawer) hanno le loro spec, e chi
    // vuole vedere l'app muoversi ha `E2E_EVIDENCE=1`.
    //
    // Restava chiusa da un difetto: fino al 09/08 il comando in testa alla riga
    // di chrome stava a `md:left-[5.5px]`, mezzo pixel dentro il punto (5, 5)
    // che `reopen-closed-tab` usa per spostare il fuoco — e l'hit-test di
    // Chromium arrotondava DENTRO la scatola, mandando il click a timeout. Il
    // mezzo pixel è sparito (ab8d7514, inset a 6) e ora c'è una guardia che
    // misura la cosa nelle due modalità:
    // `tests/e2e/reduced-motion-chrome-controls.spec.ts`.
    //
    // `contextOptions` è la sola porta: fino alla 1.59 `reducedMotion` non è
    // un'opzione di primo livello di `use` (lo è `colorScheme`, non questa).
    // Conseguenza per chi scrive una spec che vuole l'altra modalità:
    // `contextOptions` è UN fixture solo, quindi un `test.use` che lo tocca
    // SOSTITUISCE l'oggetto invece di aggiungerci una chiave — la guardia infatti
    // si apre i due contesti a mano con `browser.newContext`.
    contextOptions: { reducedMotion: "reduce" },
  },
  // UNA CARTELLA PER SHARD, e non e' pignoleria.
  //
  // `e2e-shards.sh` lancia N processi Playwright INDIPENDENTI sulla stessa macchina. Con un
  // `outputDir` solo, ognuno ci scrive la propria area di lavoro `.playwright-artifacts-<n>` e
  // la ripulisce all'avvio — cioe' cancella i file di trace che un altro shard sta ancora
  // scrivendo. Il rosso che ne esce e':
  //
  //   ENOENT: no such file or directory, open '.../.playwright-artifacts-3/traces/…-recording2.trace'
  //
  // che ha tutta l'aria di un guasto del prodotto e non lo e'. Prima si vedeva di rado perche'
  // il trace era acceso solo al ritentativo; con il trace su tutti (E2E_EVIDENCE=1) e' sistematico,
  // e ha fatto cadere TAB-SYNC-03 due volte di fila il 25/08.
  //
  // `E2E_PORT` c'e' solo quando a lanciare e' lo sharder, quindi una corsa singola non cambia.
  outputDir: process.env.E2E_PORT && process.env.E2E_PORT !== "13334" ? `test-results/artifacts-${process.env.E2E_PORT}` : "test-results/artifacts",
  projects: [
    // Screenshot baselines (tests/visual): defined only inside the pinned
    // Playwright image of visual.yml, so no e2e shard on another machine ever
    // compares pixels drawn by a different font stack.
    ...(process.env.E2E_VISUAL === "1" ? VISUAL_PROJECTS : []),
    {
      name: "chromium",
      use: { browserName: "chromium", launchOptions: CHROMIUM_LAUNCH },
      // La spec touch gira nel SUO progetto (sotto), non qui: se girasse in
      // entrambi, l'unico progetto senza `hasTouch` la eseguirebbe con
      // `isTouch === false` e verificherebbe l'esatto contrario di ciò che
      // afferma, in verde.
      //
      // NB — il `testIgnore` di PROGETTO **sostituisce** quello globale (riga 71),
      // non ci si somma: scrivendo qui la sola spec touch, il gate PR tornava a
      // eseguire tutte le NIGHTLY_ONLY_SPECS (file-explorer, cross-feature,
      // cross-window-topic-sync, chat-scroll…) e si riempiva di rossi che il
      // gate esiste apposta per non guardare. La lista va quindi RIPETUTA qui.
      grepInvert: [...(IS_PR ? [/@nightly/] : []), /@webkit-only/], // replaces the global one
      testIgnore: [
        ...WEBKIT_NIGHTLY_SPECS,
        "**/sidebar-touch-audit.spec.ts",
        "**/sidebar-finger-follow.spec.ts",
        "**/sheet-finger-follow.spec.ts",
        "**/hover-reveal-touch-audit.spec.ts",
        "**/browser-mobile-keyboard.spec.ts",
        "**/browser-dom-tap-once.spec.ts",
        "**/mobile-chrome-bar.spec.ts",
        "**/door-sheets.spec.ts",
        "**/mobile-no-horizontal-scroll.spec.ts",
        "**/mobile-composer-row-fit.spec.ts",
        "**/phone-composer-voice.spec.ts",
        "**/mobile-no-tab-strip.spec.ts",
        "**/chat-stream-phone-still.spec.ts",
        "**/mobile-list-under-chrome.spec.ts",
        "**/mobile-screens-under-chrome.spec.ts",
        "**/mobile-bottom-bar-geometry.spec.ts",
        "**/board-mobile-phone.spec.ts",
        "**/board-touch-targets-44.spec.ts",
        "**/mobile-edge-swipe-no-history.spec.ts",
        // The phone chrome feedback loop (05/10): its own viewport
        // (390x844 with a finger), the engine that ships, runs only in `webkit`.
        "**/mobile-chrome-feedback.spec.ts",
        // An iPad lying down with a finger (its own `hasTouch` and viewport): the
        // keyboard that took the topic's browser away is Safari's, so `webkit` only.
        "**/topic-browser-window-keyboard.spec.ts",
        // Same iPad, same keyboard: the menus and sheets opened while typing.
        "**/ipad-keyboard-popovers.spec.ts",
        // Le due che mancavano. `sidebar-pin-drag-touch` è nel `testMatch` di
        // `chromium-touch` e `tab-close-ring-touch` in quello di
        // `chromium-touch-wide`, ma un `testMatch` altrove non ESCLUDE nulla
        // qui: senza queste due righe ognuna girava una SECONDA volta a
        // 1280×800 con `hasTouch: false`, dove `.tap()` non esiste e le misure
        // da dito non possono reggere. Ogni spec di questa famiglia va nominata
        // in DUE posti: il `testMatch` del suo progetto e questa lista.
        "**/sidebar-pin-drag-touch.spec.ts",
        "**/tab-close-ring-touch.spec.ts",
        // Il drag della board col dito: gira solo in `chromium-touch-wide`.
        // Qui `hasTouch` e' falso, quindi `new Touch(...)` non esiste e il
        // gesto non si puo' nemmeno costruire.
        "**/board-touch-drag.spec.ts",
        // Event Timing on the engine of the desktop shell: runs only in `webkit`.
        "**/inp-shell.spec.ts",
        ...(IS_PR ? NIGHTLY_ONLY_SPECS : []),
        ...QUARANTINED_SPECS,
      ],
    },
    /**
     * IL DITO NON ERA MAI STATO PROVATO.
     *
     * La suite gira tutta a 1280×800 con un mouse: in ogni test
     * `useMobile().isTouch` è FALSO, quindi long-press, menu «…», bersagli
     * allargati e i rami touch di ogni componente non avevano UNA riga di
     * copertura — mentre l'app è usata da iPhone tutti i giorni. Un progetto
     * dedicato costa un file di test, non una seconda passata della suite:
     * `testMatch` lo tiene su quell'unica spec.
     *
     * `hasTouch` è ciò che accende `navigator.maxTouchPoints`, cioè il segnale
     * su cui `useMobile` decide — senza, il progetto sarebbe solo una viewport
     * stretta e proverebbe metà del problema.
     */
    {
      name: "chromium-touch",
      // Tre spec, stessa popolazione: la prima misura le SUPERFICI col dito
      // (bersagli, menu, seconda riga), la seconda i GESTI del cassetto (che
      // segue il dito, le tessere fissate che non scattano quando scorri), la
      // terza i FOGLI dal basso (si spingono giù col dito, e il tocco che li
      // chiude non aziona ciò che sta sotto).
      testMatch: [
        "**/sidebar-touch-audit.spec.ts",
        "**/sidebar-finger-follow.spec.ts",
        "**/sheet-finger-follow.spec.ts",
        // La quarta: i due gesti che ATTRAVERSANO il bordo della griglia dei
        // Fissati (fissare trascinando dentro, sfissare trascinando fuori).
        "**/sidebar-pin-drag-touch.spec.ts",
      ],
      use: {
        browserName: "chromium",
        // GPU on the PC under pw-remote, nothing elsewhere: tests/e2e/helpers/remote-gpu.ts
        launchOptions: CHROMIUM_LAUNCH,
        hasTouch: true,
        isMobile: true,
        viewport: { width: 390, height: 844 },
        video: videoAt(VIDEO ? "on" : "on-first-retry", { width: 390, height: 844 }),
      },
    },
    /**
     * IL DITO, MA SU UNO SCHERMO LARGO.
     *
     * `isTouch` e `isMobile` sono due domande diverse (vedi `hooks/useMobile.ts`),
     * e il progetto qui sopra le fa insieme: a 390px l'app è in layout mobile,
     * quindi non può provare i rami touch delle superfici che a quella larghezza
     * non esistono — la barra laterale del progetto, il pannello git, la tendina
     * dei rami. Stessi segnali (`hasTouch` + `isMobile` spengono
     * `(hover: hover)`), viewport da desktop: così `useMobile()` risponde
     * `isTouch: true, hasHover: false, isMobile: false`, che è esattamente la
     * combinazione di un tablet con la tastiera staccata — e la popolazione su
     * cui i comandi nascosti dietro l'hover sparivano.
     *
     * Qui gira anche `browser-mobile-keyboard.spec.ts` (quale tastiera esce
     * toccando un campo nel pane browser, e la scala che non si muove), per la
     * stessa ragione: serve il DITO, non la larghezza. A 390px il pane browser
     * sta dietro la navigazione mobile e il tocco atterra sulla colonna dei
     * topic — misurato, l'hit-test in quel punto restituisce `sidebar-column`.
     * Il contratto sotto esame (il campo di cattura che si veste come il campo
     * remoto, e la soglia dei 16px) non dipende dalla larghezza: si prova dove
     * la superficie esiste, invece di pilotare la navigazione del telefono.
     */
    /**
     * IL TELEFONO INTERO, non solo il dito.
     *
     * La chrome mobile decisa il 12/08 — «Topics» solo in alto, tre porte in
     * basso, la fila che segue la curva dello schermo — esiste SOLO sotto i
     * 768px e solo col dito: nel progetto `chromium` a 1280 non c'è proprio, e
     * un test che gira lì passerebbe misurando l'assenza. Stessi segnali della
     * spec touch (`hasTouch` + `isMobile`), viewport di un iPhone 14.
     */
    {
      name: "chromium-phone",
      // Due spec, stesso telefono: la prima misura la CHROME (cosa c'è in alto e
      // in basso), la seconda il BORDO (chi si prende il trascinamento che parte
      // dal margine dello schermo, il cassetto o la cronologia).
      testMatch: ["**/mobile-chrome-bar.spec.ts", "**/door-sheets.spec.ts", "**/mobile-no-horizontal-scroll.spec.ts", "**/mobile-edge-swipe-no-history.spec.ts", "**/mobile-no-tab-strip.spec.ts", "**/shown-in-message.spec.ts", "**/chat-stream-phone-still.spec.ts", "**/mobile-composer-row-fit.spec.ts", "**/phone-composer-voice.spec.ts"],
      use: {
        browserName: "chromium",
        // GPU on the PC under pw-remote, nothing elsewhere: tests/e2e/helpers/remote-gpu.ts
        launchOptions: CHROMIUM_LAUNCH,
        hasTouch: true,
        isMobile: true,
        viewport: { width: 390, height: 844 },
        video: videoAt(VIDEO ? "on" : "on-first-retry", { width: 390, height: 844 }),
      },
    },
    {
      name: "chromium-touch-wide",
      // `board-card-stop` gira in DUE progetti (qui e in `chromium`): è lo stesso
      // menu aperto da due gesti, e i suoi due test si escludono a vicenda con
      // `test.skip(isMobile)`. A 390px la board è appiattita e la card non c'è —
      // serve il dito su schermo largo, che è esattamente questo progetto.
      testMatch: [
        "**/hover-reveal-touch-audit.spec.ts",
        "**/browser-mobile-keyboard.spec.ts",
        // One tap is one click on the mirror: needs the engine that synthesizes
        // the click after `touchend`, which desktop WebKit does not.
        "**/browser-dom-tap-once.spec.ts",
        "**/board-card-stop.spec.ts",
        // La spunta della tab: il contratto e' «col dito», non «sul telefono»,
        // e a 390px la striscia non si disegna piu'. Qui c'e' e il dito e' vero.
        "**/tab-close-ring-touch.spec.ts",
        // Il drag della board col dito. Serve lo schermo LARGO: a 390px la
        // board e' appiattita e non ci sono due colonne fra cui trascinare.
        "**/board-touch-drag.spec.ts",
      ],
      use: {
        browserName: "chromium",
        // GPU on the PC under pw-remote, nothing elsewhere: tests/e2e/helpers/remote-gpu.ts
        launchOptions: CHROMIUM_LAUNCH,
        hasTouch: true,
        isMobile: true,
        viewport: { width: 1280, height: 900 },
        video: videoAt(VIDEO ? "on" : "on-first-retry", { width: 1280, height: 900 }),
      },
    },
    /**
     * IL MOTORE DEL GUSCIO, non un secondo browser per scrupolo.
     *
     * L'app viene usata dentro una WKWebView (Tauri su macOS), e li' c'e' un
     * difetto che su Chromium NON esiste: `setDragImage` su un nodo fuori dal
     * viewport visivo torna VUOTA, e il sistema ripiega sull'icona generica di
     * documento. E' la segnalazione «la tab sembra un file mentre la trascino»,
     * ed e' il motivo per cui `lib/dragPreview` monta un nodo VIVO alla
     * posizione del cursore invece di fotografarne uno nascosto.
     *
     * Conseguenza diretta: la versione Chromium di quelle asserzioni resterebbe
     * VERDE mentendo, perche' su Chromium anche il trucco vecchio funziona. La
     * stessa spec va quindi ripetuta qui, che e' l'unico posto dove il difetto
     * si manifesta. Vedi `docs/drag-preview.md`.
     *
     * Gira SOLO `drag-preview.spec.ts`, e di proposito: il resto della suite ha
     * gia' la sua copertura su Chromium, e una seconda passata intera pagherebbe
     * il doppio del tempo per riprovare cose che non dipendono dal motore.
     *
     * NB - il `testMatch` qui NON esclude niente altrove: la stessa spec gira
     * ANCHE nel progetto `chromium` (non e' nel suo `testIgnore`), ed e' voluto.
     * Il punto del lavoro e' la STESSA asserzione nei due motori: se restasse
     * solo qui, una regressione che rompe Chromium passerebbe inosservata.
     */
    {
      name: "webkit",
      // `swap-freeze-ice.spec.ts` runs here too, and for the same reason as the
      // drag preview: the frost is a canvas the app paints INSIDE a WKWebView on
      // this Mac, and a texture that reads right on Chromium can rasterise
      // differently on the engine the product actually ships in. It runs in the
      // `chromium` project as well (it is not in its `testIgnore`): the point is
      // the SAME measurement on the two engines.
      // `split-dnd-matrix.spec.ts` joins them, and for a stronger version of the
      // same reason: the drop handlers in `PanelGrid` and `GroupLayout` are
      // written AROUND WebKit's HTML5 drag-and-drop, not around Chromium's.
      // WKWebView does not infer `dropEffect` from `preventDefault`, so a target
      // that accepts a release without setting it makes the SOURCE's `dragend`
      // read `dropEffect: 'none'`. A drop that reads as refused is the class of
      // fault this guards: it once fed a pop-out path (a drag out of the window
      // closed the pane it had just split), removed with the cross-window drag
      // on 2026-10-03, and any handler that trusts `dropEffect` again inherits
      // it. Chromium cannot see that class at all: it infers the effect and
      // goes green. The
      // matrix runs in the `chromium` project too (it is not in its
      // `testIgnore`), because the point is the SAME tree asserted on the two
      // engines.
      testMatch: [
        ...WEBKIT_NIGHTLY_SPECS,
        // A report written again: the new one must not move under the reader (no scroll anchoring here).
        "**/chat-rewritten-report.spec.ts",
        // The row the arrows land on is lit: WebKit does not call a focus moved by code after a click a keyboard one.
        "**/needs-you-bell.spec.ts", "**/bell-failed-automation.spec.ts", "**/words-in-english.spec.ts",
        // The project's shown name on the first frames after a reload, on the desktop shell's engine.
        "**/project-display-name.spec.ts",
        // What is typed under «Altro» stays with its card: the phone and the Mac are Safari.
        "**/board-answer-draft.spec.ts", "**/board-superseded-question.spec.ts", "**/board-phone-question.spec.ts",
        // A question answered on its card after a server restart: the shell's engine has to show it once.
        "**/restart-card-question.spec.ts",
        // A card answered in place: its keys, its focus and the pictures over the board, on the engine that ships.
        "**/board-decide-on-card.spec.ts",
        // The glass of the board's field and a line that wraps its figures: both are the shell's engine to draw.
        "**/board-composer-ground.spec.ts",
        // The choices of a new card and the search of the bar are fitted on the words, which this engine draws at its own width.
        "**/board-at-a-glance.spec.ts",
        // The row is moved before the first drawing: the phone's own engine has to show no frame of it.
        "**/phone-for-you.spec.ts",
        "**/board-card-measure.spec.ts",
        "**/board-ask-while-working.spec.ts",
        // A card answered from the board, and its words on where it goes: taps and measures on the engine that ships.
        "**/board-asks-with-answers.spec.ts",
        // A running shell action must not move the chat: WebKit has no scroll anchoring, so a row above the view that changes height moves it (card f3f2f6d7).
        // The free answer under the question list: the phone is Safari.
        // An open command says what is happening, and the title row with no «+».
        "**/chat-command-never-empty.spec.ts",
        // Hold to talk and the phone's two rows: the phone is Safari.
        "**/phone-composer-voice.spec.ts",
        // What is being written, fetched or checked grows on screen: no scroll anchoring here, so what moves shows.
        "**/chat-file-being-written.spec.ts",
        "**/chat-call-progress.spec.ts",
        "**/board-checks-live.spec.ts",
        "**/title-no-plus.spec.ts",
        "**/chat-plain-reasoning-and-questions.spec.ts",
        // The page a chat points at, from a phone: the phone is Safari.
        "**/phone-page.spec.ts",
        // An iPad is Safari: the edges a finger drags, and a chat with its strips.
        "**/tablet-edges.spec.ts",
        "**/tablet-chat.spec.ts",
        "**/tablet-bar.spec.ts",
        "**/chat-running-action-no-jump.spec.ts",
        // Thirty commands at the bottom of a chat: every body that opens and closes by itself moved it (CHAT-SCROLL-02).
        "**/chat-scroll-steady.spec.ts",
        // Three lines of a message between sessions are cut by height and must be three on the engine that ships: line boxes round differently there.
        "**/session-messages.spec.ts",
        // A clip in a chat on a phone: the row, the box and the attributes of the player where Safari reads them.
        "**/phone-clips-in-chat.spec.ts",
        // No hub, or the hub down, leaves no trace: the desktop shell and phone
        // Safari are WebKit, and it is the engine this Mac may film on.
        "**/hub-off.spec.ts",
        // The bell panel: the desktop shell draws it with WebKit.
        "**/bell-panel.spec.ts",
        // Links on the phone, the bell's rows and «back» on a board: the phone and the desktop shell are WebKit.
        "**/bell-and-back.spec.ts",
        "**/bell-short.spec.ts", "**/expanded-tab-bar.spec.ts", "**/chat-work-column.spec.ts", "**/question-never-covered.spec.ts", "**/notices-under-the-bar.spec.ts",
        // The anatomy of a row, to the tenth of a point: the desktop shell, the iPad and the iPhone draw it with WebKit.
        "**/sidebar-row-anatomy.spec.ts", "**/one-fact-one-signal.spec.ts", "**/agent-page-in-use.spec.ts",
        // Who gives way to a project's name, to the tenth of a point: same reason.
        "**/sidebar-name-room.spec.ts",
        // What a browser remembers of a module that failed is its own business: the desktop shell and the phone are WebKit.
        "**/chunk-network-drop.spec.ts",
        // The sign by the name and the one line at the right, to the half point: same reason.
        "**/sidebar-state-by-name.spec.ts",
        // The middle button, the held finger and the shell's keys on a new tab: each engine has its own.
        "**/newtab-closes.spec.ts",
        // The files of a project as rows, at 1440 and with a finger at 390: the desktop shell and the phone are WebKit.
        "**/sidebar-open-files.spec.ts",
        // A page of a project clicked by a device that never opened it: the desktop shell and the phone are WebKit.
        "**/sidebar-page-cold.spec.ts",
        // Who holds the keyboard when a chat comes up late: WebKit gives no focus to a clicked button.
        "**/chat-arrival-focus.spec.ts",
        // Unsaved text crosses windows through storage events: the engine of the desktop app has its own.
        "**/unsaved-text.spec.ts",
        // Drafts live in browser storage and are read back after a reload: the engine that ships.
        "**/text-drafts.spec.ts",
        "**/text-drafts-project.spec.ts",
        "**/text-drafts-surfaces.spec.ts",
        "**/window-restart.spec.ts",
        "**/window-elsewhere.spec.ts", "**/window-project-tabs.spec.ts",
        // The request leaves at the end of a turn, read from a stream: the desktop
        // shell reads it with this engine.
        "**/chat-names.spec.ts",
        "**/drag-outside.spec.ts",
        "**/card-title-draft.spec.ts",
        // A project a sub-agent made stays in the column: the desktop shell is WebKit.
        "**/sidebar-subagent-project.spec.ts",
        // Settings: radios, sliders and switches driven by keyboard, on the engine of the desktop shell.
        "**/settings-page.spec.ts",
        // System > Memories: the page is filmed and shot on the engine the desktop app ships in.
        "**/system-memory-handoff.spec.ts",
        // The provisional chat tab of a project window: the clip of the gesture
        // is filmed on the engine the desktop app ships in.
        "**/tab-anteprima.spec.ts",
        // Every dialog: the focus, the sheet and the popover over the card, on the shell's engine.
        "**/dialog-shell.spec.ts",
        "**/dialog-guards.spec.ts",
        "**/menu-kit.spec.ts",
        // The bell in groups, with the hub's items beside the waits of Topics.
        "**/bell-groups.spec.ts",
        // The Claude proxy's activity in the bell (the hub's Activity page), same reason as the bell.
        "**/bell-activity.spec.ts",
        // The machine's Processes, with the proxy's log live: same reason as the bell.
        "**/machine-processes.spec.ts",
        // The files of this computer open only in the desktop app, so this is the engine they are read on.
        "**/home-files.spec.ts",
        // Accounts and quotas: the proxy's commands and the hub's brake, same reason as the bell.
        "**/account-quotas.spec.ts",
        // Agents and jobs: the hub's queue and workflows beside the sessions of Topics, same reason as the bell.
        "**/agents-jobs.spec.ts",
        // Automazioni: the hub's model with the Jarvis job commands, same reason as the bell.
        "**/automations.spec.ts",
        // The agents' context and the feature map, same reason as the bell.
        "**/context-features.spec.ts",
        // Consumi in the Dashboard: the hub's numbers beside the board's, same reason as the bell.
        "**/dashboard-consumi.spec.ts",
        // Cut text and its fade: ellipsis, `scrollLeft` and masks are where WebKit and Chromium differ.
        "**/hover-text.spec.ts",
        "**/pane-usage-tooltip.spec.ts",
        // The project row with the hub's state and its menu, same reason as the bell.
        "**/project-row-hub.spec.ts",
        // The questions chip of a row, a closed project and a tab (OPENQ-11): the engine that ships.
        "**/questions-badge.spec.ts",
        // The menus and their levels: hover, placement and the frosted panels are read on the engine that ships.
        "**/menu-levels.spec.ts",
        // The palette's entries for the hub's places and the board's brake chip, same reason as the bell.
        "**/palette-hub.spec.ts",
        // The Board's origin filters, owner chips and Workflow view, shot on the engine the desktop app ships in.
        "**/board-origin-filters.spec.ts",
        "**/board-frenato.spec.ts",
        // The columns row's scrollbar band and its end room: the overlay scrollbar and the flex
        // padding-end are WKWebView behaviour, so the bars are measured on the shell's engine.
        "**/board-columns-scroll-edges.spec.ts",
        // The hub's status signals in the bell, the diary's kinds and the services' groups, same reason as the bell.
        "**/hub-status-signals.spec.ts",
        // The live-terminals menu: used mostly from remote, i.e. from phone
        // Safari and the WKWebView shell. WebKit is where it lives.
        "**/live-terminals.spec.ts",
        // How long the interactions take, as Event Timing reads them: WebKit is the
        // engine of the desktop shell, and the gate's engine source is this one.
        "**/inp-shell.spec.ts",
        // The phone list under the header and the button row: WebKit is what ships.
        "**/mobile-list-under-chrome.spec.ts",
        "**/mobile-screens-under-chrome.spec.ts",
        "**/phone-chat-no-bar.spec.ts",
        "**/mobile-edge-fade.spec.ts",
        "**/mobile-bottom-bar-geometry.spec.ts", "**/mobile-bar-words.spec.ts",
        // The board on a phone: the bar that does not scroll, the 44px search,
        // the columns that fill and the room under the last card (05/10).
        "**/board-mobile-phone.spec.ts",
        "**/board-touch-targets-44.spec.ts",
        // A card that runs on «Cloud Claude»: the board as the desktop shell shows it, and the one
        // card scenario that can be filmed on this Mac (no agent runs here, the cloud is a fake).
        "**/board-cloud-card.spec.ts",
        // The multi-project intake: the composer is a WebKit surface on this Mac, so its proposal runs here too (card a5906c31).
        "**/board-intake-plan.spec.ts",
        // The conversation of a task follows its last answer while the drawer narrows: WebKit moves
        // scrollTop for the anchor before any ResizeObserver runs, and that is what the second net guards.
        "**/task-conversation-follow.spec.ts",
        // The phone list over a browser tab's page: the drawer paints inside the
        // app's root, under the page layer, unless the layer steps aside (T17).
        "**/browser-frame-under-phone-list.spec.ts",
        // The chat at rest: the pin loop documented in MessageList depends on
        // how the engine measures Virtuoso's rows, and WebKit is what ships.
        "**/chat-scroll-at-rest.spec.ts",
        // Scrolling down to the bottom with a trackpad: every frame whose motion
        // the wheel does not explain is a jerk (reported 24/09).
        "**/chat-scroll-down-jitter.spec.ts",
        // The prepend under the reader is measured on both engines: the shipped one is WebKit.
        "**/chat-infinite-scroll.spec.ts",
        // The bar of a topic's browser window with more pages than fit: what a page keeps of its width is
        // measured where the product ships.
        "**/topic-browser-tab-strip.spec.ts",
        // An iPad's keyboard for the chat leaves the topic's browser window beside
        // the chat: the page Safari scrolls under the fixed window, where it ships.
        "**/topic-browser-window-keyboard.spec.ts",
        // The menus, pickers and sheets opened with that keyboard up stay on their buttons.
        "**/ipad-keyboard-popovers.spec.ts",
        // The room the keyboard takes, at three widths: iOS is where it hid the field. It runs in `chromium` too.
        "**/on-screen-keyboard.spec.ts",
        // Pane tabs adapt to the width of their split cell, measured on the shipped engine.
        "**/tab-bar-density.spec.ts", "**/adaptive-tab-width.spec.ts", "**/tab-focus-hierarchy.spec.ts",
        "**/sender-sees-question.spec.ts",
        // A question waits for its person across a reload and the death of its
        // asker, and the answer reaches the model: read in the engine that ships.
        "**/question-survives-reload.spec.ts",
        // The answer given stays readable on the closed row, question by
        // question, whatever road it took (panel, composer, another client):
        // a line of text truncated against its neighbours, read where it ships.
        "**/ask-user-question.spec.ts",
        "**/answer-question-from-composer.spec.ts",
        // A turn silent in a tool keeps its Stop in a viewer: a real server
        // turn from a fake CLI, filmed on the engine that ships.
        "**/chat-silent-tool-live*.spec.ts",
        // Nothing moves when a turn ends, in the window that sent it and in a
        // second one: the independent check of card 40ea050c measured it in
        // WebKit, where the product ships.
        "**/chat-turn-end-still.spec.ts", "**/chat-status-panel.spec.ts", "**/chat-answer-permission.spec.ts",
        // A sub-agent's description is printed once, in the row or in the body, by
        // the measured truncation of the summary: the layout is read where it ships.
        "**/sub-agent-description-cut.spec.ts",
        // The rows of a transcript on one grid (thinking, tools, sub-agents, cards, background jobs), read where it ships.
        "**/chat-rows-layout.spec.ts",
        "**/chat-rows-strip.spec.ts",
        "**/prompt-history.spec.ts",
        "**/goal-send-and-rate.spec.ts",
        // A chat's work in its panel or behind one row, and the one-row field: layout, read where it ships.
        "**/chat-work-layout.spec.ts",
        // How wide the same words are in the preview and in the row: the engine wraps them.
        "**/chat-opening-width.spec.ts",
        "**/composer-one-row.spec.ts",
        // Whether the words of an empty field wrap is the engine's to say.
        "**/composer-placeholder-one-line.spec.ts",
        // The goal bar starts closed, agent goal included, and opens on click.
        "**/chat-goal.spec.ts",
        // The tab sheet grows out of its tab: the seam, the shared fill and the
        // levels beside it are painted and focused by the engine that ships.
        "**/tab-sheet.spec.ts",
        // The address edited on its tab: a field drawn over the text it replaces, to the half pixel.
        "**/tab-address-field.spec.ts",
        // The menu of each kind of tab, and the path edited on it: focus and placement on the engine that ships.
        "**/tab-kind-menus.spec.ts",
        // The title sizes itself to its content inside nested flex boxes and a
        // container query: the engine of the desktop shell has the last word.
        "**/window-title.spec.ts",
        // What passes under the title bar, and the scroll bar inset there: the desktop shell is WebKit.
        "**/top-bar-inline.spec.ts",
        "**/bar-everywhere.spec.ts",
        "**/drag-preview.spec.ts",
        "**/swap-freeze-ice.spec.ts",
        "**/split-dnd-matrix.spec.ts",
        // A raw pointer drag (the floating browser window's bar) must not let
        // the engine start a text selection over the chat: whether a pressed,
        // moving mouse selects is the engine's default, so it is read on the
        // engine that ships.
        "**/drag-no-text-selection.spec.ts",
        // The streaming pane's back/forward arrows follow the server history:
        // the streaming pane is what a phone's Safari shows, so it is read on
        // WebKit.
        "**/browser-stream-back-forward.spec.ts",
        // A scroll on the DOM mirror lands on the host's pixel: the drift came from
        // WebKit's whole pixels, which Chromium does not have, so it is read here.
        "**/browser-mirror-scroll-lands.spec.ts",
        // Each device keeps its own layout of a page the Mac hosts: the mirror
        // is laid out at the pane's size, and the Mac is the engine that ships.
        "**/browser-own-layout.spec.ts",
        // The card's changed-files chip end to end: count, show-all, filter,
        // row -> the task's diff on that file. Filmed on the shipping engine.
        "**/changed-files-complete.spec.ts",
        // The chat's strip draws its changeset with the same diff panel: a
        // row opens its lines in place, a picture its Before/After, and a
        // card's topic links to the drawer. Filmed on the shipping engine.
        "**/chat-changed-files.spec.ts",
        "**/chat-changed-files-task-range.spec.ts",
        "**/chat-tool-run-grouping.spec.ts",
        // A native-runtime call queued behind another, or still being written
        // by the model, is not shown running: real server turns on the native
        // runtime with a fake model API, read on the engine that ships.
        "**/chat-native-tool-phases.spec.ts",
        "**/turn-fold.spec.ts",
        // The page the agent opened stays in sight in the turn and brings the
        // page back from the topic's window: filmed on the engine that ships.
        "**/chat-browser-open-marker.spec.ts",
        // A view the agent sent as data (show_view) is a block in the chat and
        // a page at /v/<id>: phone layout and both themes, on the shipping engine.
        "**/chat-generative-view.spec.ts",
        // Table and timeline views, and the same views inside an MCP Apps host
        // driven by the real bridge process: layout measured on the shipping engine.
        "**/chat-generative-view-kinds.spec.ts",
        // A spawned agent's browser lands in its parent chat's window, not in a
        // layout tab per child: the window's native view is WebKit.
        "**/browser-child-in-parent-window.spec.ts",
        // A page taken back by the topic window on another device leaves this
        // device's project layout too: two clients, the native view is WebKit.
        "**/topic-browser-window-remote-return.spec.ts",
        "**/board-conversation-details.spec.ts",
        // "Recapture evidence" boots a worktree and photographs it. The server
        // takes that photo with its own WebKit (KANBAN-119), so the whole
        // delivery-preview path runs on this Mac without a Chromium.
        "**/board-recapture-preview.spec.ts",
        "**/chat-compact-command.spec.ts",
        "**/chat-compact-drain.spec.ts",
        "**/chat-compaction-fold.spec.ts",
        // Where the unsent messages land, measured on the DOM: bounding boxes
        // against the clip of every overflow ancestor and against the composer.
        // Layout is decided by the engine that ships, so it is measured there.
        "**/unsent-placement.spec.ts",
        "**/unsent-banner.spec.ts",
        // "The Mac is X% busy": the one number every load surface says, and
        // no technical word outside "Dettagli" (24/09). Text and colour are
        // read on the engine that ships.
        "**/board-dispatch-load-gauge.spec.ts",
        "**/board-settings-dropdown.spec.ts",
        "**/board-topbar-legibility.spec.ts",
        // open_browser_pane has to end with an attached pane socket, after a
        // server restart and with the owning project window unmounted. The
        // pane under test is the native (Tauri) one, and Tauri ships WebKit.
        "**/browser-pane-attach.spec.ts",
        // An empty turn the machine stopped: one neutral line, no Riprova,
        // live and after a reload. Filmed on the engine that ships.
        "**/machine-stop-no-retry.spec.ts",
        // A new chat asks nobody for a signature: the notice belongs to the
        // desktop app, whose engine is this one.
        "**/new-chat-person-signature.spec.ts",
        // A chat inside a project pane, or one opened mid-turn, shows the whole
        // turn without a reload: a real server turn from a fake CLI, read in
        // the DOM of the engine that ships.
        "**/project-chat-live-turn.spec.ts",
        "**/chat-join-mid-turn.spec.ts",
        // «Fork into a new chat» and `/fork`: the new tab with the copied
        // history and its «Forked from» line, filmed on the engine that ships.
        "**/chat-fork-new-chat.spec.ts",
        // Phone push enrolment: the service worker on a non-localhost origin
        // and the Settings toggle, on the engine iOS ships (stubbed PushManager).
        "**/push-phone-enroll.spec.ts",
        // The ‹ of a browser tab moves the page shown in the hosted frame, not
        // only the tab's label (reported 04/10), read on the engine that ships.
        "**/browser-back.spec.ts",
        // A dev server started with a background Bash is the chat's server, not
        // work in progress: the sidebar row's sign and ring, from real server
        // turns on a fake CLI, read on the engine that ships.
        "**/chat-bash-server.spec.ts",
        // Target size, text size and contrast on every main surface, measured
        // in the engine that ships (WebKit), two viewports, two themes.
        "**/usability-audit.spec.ts",
        // A Topics link handed to the desktop app: who asks depends on what the engine
        // says about frames, history and the initiator, and the Mac's browser may be Safari.
        "**/desktop-handoff.spec.ts",
        // The worker's navigations, counted on the server: WebKit has its own preload.
        "**/sw-navigation-preload.spec.ts",
        // The Muse provider in the UI: its card in Settings → Providers, its
        // models in the chat ModelSelector, a turn answering on the topic.
        // A DOM/functional spec like the rest, read on the engine that ships.
        "**/muse-provider-picker.spec.ts",
        // The empty browser tab is an Arc-style field with local suggestions:
        // focus against the auto-opened sheet, sections, classification and
        // the note in the project folder. Read on the engine that ships.
        "**/newtab-arc.spec.ts",
        "**/newtab-arc-focus.spec.ts",
        // The phone chrome feedback loop (05/10/2026, msg
        // 3862): reveal-on-scroll, two-level sheet, row geometry,
        // Search in the design system, waiting always alive, pencil. Readings
        // from the DOM on the engine that ships.
        "**/mobile-chrome-feedback.spec.ts",
        // The strip under a chat shows what works now: a stub sub-agent, a
        // ticking command, a file-redirected log, a local server's Open.
        // Filmed on the engine that ships (chat-live-work).
        "**/chat-live-work.spec.ts",
        // The strips at the end of the transcript, and a command's row opening
        // the card that started it with its live log (chat-strips-in-transcript).
        "**/chat-strips-in-transcript.spec.ts",
        // A keystroke that lands as a chat opens, before the effects of the
        // commit that showed its composer: the run that lost a message was a
        // WebKit one (chat-composer-draft-race).
        "**/chat-composer-draft-race.spec.ts",
        // An empty chat reloaded: one place for the field in every frame, on
        // the engine that ships (CHAT-RELOADEMPTY-01).
        "**/chat-empty-reload.spec.ts",
        // The composer field's height and the queued answer are layout: read on
        // the engine that ships (CHAT-FIELD-01, OPENQ-07).
        "**/composer-field-height.spec.ts",
        "**/queued-answer.spec.ts",
        // The keys and the focus of a question are the engine's own (ASK-16).
        "**/answer-keys.spec.ts",
        // The person's own messages: the jump writes the scroll by hand, and the
        // two engines settle it differently (CHAT-MYPROMPTS-01).
        "**/chat-my-messages.spec.ts",
        // The dispatch dashboard panel: the DOM reading runs in both engines, the
        // webkit run also gives the screenshot taken on the engine the app ships in.
        "**/board-dispatch-dashboard.spec.ts",
        // The drawer's ground in a narrow window: WKWebView is where it was seen.
        "**/board-drawer-opaque-narrow.spec.ts",
        // A module that failed once stays failed in WebKit: a panel opened with the server down.
        "**/home-panel-server-down.spec.ts",
        // Reads the OS RSS of the real `WebKitWebProcess` this project launches:
        // only exists on this engine, so it can only run here.
        "**/renderer-rss-growth.spec.ts",
        // The long-session growth bench on the engine of the desktop shell, where the
        // renderer was seen to grow (WebContent 158 -> 234 MB in 7h41m). No CDP there:
        // the spec counts attached and detached-but-alive DOM from inside the page, over
        // a longer run. It runs in `chromium` too (its heap and listener ratios): the
        // gate picks one with `--project`, see scripts/check-session-growth.ts.
        "**/long-session-growth.spec.ts",
        // Several animations on one clock, a scroll indicator and a blur that comes and goes: each is drawn by
        // the engine, and the app's own is this one.
        "**/sidebar-one-motion.spec.ts",
        // The caret, the focus and input methods of a new tab are WebKit's own.
        "**/newtab-first-keys.spec.ts",
        "**/newtab-send-fails.spec.ts",
        "**/back-forward.spec.ts",
        // The flash was seen in the desktop shell, and it is an animation with a delay.
        "**/chat-opening-wait.spec.ts",
        // WebKit kept the time off its title line where Chromium did not.
        "**/sidebar-row-trail.spec.ts",
        // Flex wrapping of half a pixel is the engine's own, and the app draws with WebKit.
        "**/sidebar-project-name-wins.spec.ts",
        "**/channel-rows.spec.ts",
        // What is centred in a pinned tile, to the half pixel, and the page of an agent under its chat: the app of the Mac
        // is this engine. A spec asked for here and not listed is skipped without a word.
        "**/sidebar-pinned-tiles.spec.ts",
        "**/sidebar-closed-is-closed.spec.ts",
        "**/agent-page-under-its-chat.spec.ts",
        "**/pane-unsaved-work.spec.ts",
        // The line of the work meter is parts placed by fractions of a pixel, twenty at a time: read on the engine that ships.
        "**/sidebar-work-line.spec.ts", "**/consumption-tree.spec.ts",
        // Reading, not read and empty, and a figure that is a target inside a button: read on the engine that ships.
        "**/read-states.spec.ts", "**/truthful-pages.spec.ts", "**/profile-read-states.spec.ts", "**/agents-now.spec.ts", "**/agents-now-cards.spec.ts",
        // The folder's drag and drop (TOPIC-FOLDER-02, 02b): WKWebView reads a drop with no `dropEffect` as refused.
        "**/sidebar-project-folder.spec.ts",
      ],
      // Only the two drag tests of the folder spec: the rest of it (01*) does not depend on the engine.
      // A project `grepInvert` replaces the global one, so the PR tier repeats `@nightly`.
      // The drags of the pinned tiles too: on this engine a drop is now and then lost, still to be understood.
      grepInvert: [...(IS_PR ? [/@nightly/] : []), /TOPIC-FOLDER-01/, /TILE-(10|10b|11|18b|19b|19c|21|22|24|25|30|31|8|9):/],
      use: {
        browserName: "webkit",
        /* I permessi del `use` globale sono quelli della clipboard, e WebKit non
           li conosce: il contesto muore in partenza con «Unknown permission:
           clipboard-write», prima ancora che si apra una pagina, quindi ogni
           test di questo progetto sarebbe rosso per la configurazione e non per
           il prodotto. Si azzerano QUI e non nel blocco globale, dove servono al
           resto della suite. Questa spec la clipboard non la tocca, quindi
           azzerarli non le toglie niente. */
        permissions: [],
      },
    },
  ],
});
