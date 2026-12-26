/**
 * I PERMESSI CHE IL GUSCIO DEVE DICHIARARE.
 *
 * Su macOS un permesso non dichiarato non e' un permesso negato con un
 * messaggio: e' una richiesta che fallisce SUBITO e senza pannello. L'utente
 * preme, non succede niente, e non c'e' niente da leggere da nessuna parte.
 *
 * E' successo davvero, ed e' costato giorni. La dettatura e la nota vocale non
 * hanno mai funzionato nel guscio desktop, e la caccia era partita dal telefono
 * perche' e' li' che si era notato per primo. Misurato il 14/08 sull'app
 * installata (`~/Applications/Topics.app/Contents/Info.plist`): nessuna chiave
 * `Usage`, nemmeno una. `getUserMedia({audio:true})` non poteva riuscire in
 * nessuna versione.
 *
 * Questo test guarda il SORGENTE del plist, che e' l'unico posto in cui la
 * dichiarazione si puo' perdere: `tauri build` lo fonde nel bundle, quindi se
 * la chiave c'e' qui c'e' anche nell'app.
  * @covers STT-04
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PLIST = join(import.meta.dir, "..", "..", "desktop-tauri", "src-tauri", "Info.plist");

/**
 * Cosa il guscio CHIEDE al sistema, e quindi cosa deve dichiarare.
 *
 * Una voce si aggiunge qui quando il client inizia a usare quella capacita',
 * non quando qualcuno si accorge che non funziona.
 */
const REQUIRED = [
  {
    chiave: "NSMicrophoneUsageDescription",
    perche: "la dettatura e la nota vocale chiamano getUserMedia({audio:true})",
  },
];

describe("il guscio dichiara i permessi che chiede", () => {
  const plist = readFileSync(PLIST, "utf8");

  for (const { chiave, perche } of REQUIRED) {
    test(`${chiave} — ${perche}`, () => {
      expect(plist).toContain(`<key>${chiave}</key>`);
    });

    test(`${chiave} ha una frase VERA, non un segnaposto`, () => {
      // La stringa e' cio' che macOS mostra nel pannello del permesso, ed e' il
      // punto in cui una persona decide se dire di si'. Una frase generica la'
      // dentro e' il motivo per cui un permesso viene negato.
      const m = plist.match(new RegExp(`<key>${chiave}</key>\\s*<string>([^<]*)</string>`));
      expect(m, `${chiave} non ha una <string> accanto`).not.toBeNull();
      const frase = (m?.[1] ?? "").trim();
      expect(frase.length, `la frase di ${chiave} e' troppo corta per spiegare qualcosa`).toBeGreaterThan(40);
      expect(frase.toLowerCase()).not.toContain("todo");
      expect(frase.toLowerCase()).not.toContain("lorem");
    });
  }

  test("il plist resta un plist valido (una chiave orfana lo rompe in silenzio)", () => {
    const chiavi = (plist.match(/<key>/g) ?? []).length;
    const chiusure = (plist.match(/<\/key>/g) ?? []).length;
    expect(chiavi).toBe(chiusure);
    expect(plist).toContain("</plist>");
  });
});

/**
 * A SITE ASKS, TOPICS DOES NOT.
 *
 * A camera or microphone request from a page goes through the engine's own
 * question. Dictation, in Topics' own windows, must not ask again at every start.
 *
 * Read from the source because the rule has to hold for the NEXT builder too: a
 * new way of opening a site that forgets the handler still compiles and works.
 * @covers BROWSER-PERM-01
 */
describe("a site asks before it uses the camera or the microphone", () => {
  const SRC = join(import.meta.dir, "..", "..", "desktop-tauri", "src-tauri", "src");
  const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".rs"))
    .map((file) => ({ file, code: readFileSync(join(SRC, file), "utf8").replace(/^\s*\/\/.*$/gm, "") }));

  // One entry per webview the shell builds, cut at the next one. It is a site
  // unless it plainly loads Topics: the bundled app, or `main` built again.
  const webviews = sources.flatMap(({ file, code }) =>
    code
      .split(/Webview(?:Window)?Builder::new\(/)
      .slice(1)
      .map((chain) => ({
        file,
        chain,
        ownWindow: chain.startsWith('"main"') || /^[^;]*?WebviewUrl::App\(/.test(chain),
      })),
  );

  test("every webview that opens a site hands the question to the engine", () => {
    const sites = webviews.filter((w) => !w.ownWindow);
    // The panes, and the popups a page opens from them.
    expect(sites.length).toBeGreaterThanOrEqual(2);
    for (const { file, chain } of sites) {
      expect(
        chain.includes(".on_permission_request(site_permission)"),
        `${file}: a webview opens a site without site_permission: ${chain.slice(0, 80)}`,
      ).toBe(true);
    }
  });

  test("the answer is the engine's own question, never a yes", () => {
    const all = sources.map((s) => s.code).join("\n");
    const body = all.match(/fn site_permission\([^)]*\)[^{]*\{([^}]*)\}/)?.[1] ?? "";
    expect(body).toContain("PermissionResponse::Default");
    expect(body).not.toContain("Allow");
  });

  test("Topics' own windows set no handler, or dictation would ask at every start", () => {
    const own = webviews.filter((w) => w.ownWindow);
    expect(own.length).toBeGreaterThanOrEqual(1);
    for (const { file, chain } of own) {
      expect(chain.includes(".on_permission_request("), `${file}: ${chain.slice(0, 80)}`).toBe(false);
    }
  });
});
