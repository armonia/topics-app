# Accessi dentro Topics, senza Helium (card ed2a6cdf)

Stato al 24/12, prove sul Mac nel riquadro nativo (WKWebView), Helium aperto ma non usato.

## 0. Cosa è stato provato

| Passo | Esito |
|---|---|
| Login di Claude via mail nel riquadro, guidato | **Riesce** fino alla pagina di consenso, senza verifiche anti-robot |
| Autorizza e callback locale | **Non provato fino in fondo**: due clic sintetici senza callback, poi il riquadro è stato chiuso |
| «Accedi con Google» | Non provato |
| Riquadro non in vista o finestra coperta | Non provato |

Trovato in prova:

- Una scheda di card che nessuna finestra mostra gira in Chromium headless, non nel riquadro. Il
  riquadro nativo si ottiene portandolo in una finestra (`browser_focus_tab`).
- Sul riquadro nativo `browser_eval` rende un oggetto come testo plist, non JSON.
- Lo user agent della WKWebView non ha `Version/… Safari/…`. Ipotesi, da provare: Google lo rifiuta.
- La pagina ha mostrato un avviso «sei offline» con `navigator.onLine` vero; un secondo invio è passato.

Secondo giro, 24/12 sera, schermo del Mac bloccato e carico alto (37-99):

| Passo | Esito |
|---|---|
| Montare il riquadro nativo da una card | Riesce, ma la pagina è `hidden` |
| Login guidato via mail | La mail col link arriva; il riquadro cade (502) prima di aprirlo |
| Tenere il riquadro collegato | No: si scollega e ricollega di continuo |

Con lo schermo bloccato il login da solo non regge: lo risolve la card 6221856c (riquadro nativo in
background). Lo script ora ripete le navigazioni e chiude con un messaggio, senza traceback.
Altro guasto visto: la scheda di card non si apre per un errore di ripristino di IndexedDB
(card 46ca9344).

## 1. Cosa può far fallire la prova

| # | Fatto nel codice | Effetto possibile | Dove |
|---|---|---|---|
| R1 | Un riquadro non in vista viene nascosto (`setHidden`). Resta vivo mentre un'operazione dell'agente è in corso, mentre l'agente risulta attivo o mentre un altro dispositivo lo guarda. | Tra un comando e il successivo la pagina torna `visibilityState: hidden`: è il quadro del consenso di Claude rimasto sospeso in Helium. | `client/src/hooks/useTauriBrowser.ts` (`nativeWanted`, `runOp`) |
| R2 | WebKit considera nascosta anche una pagina in una finestra coperta o ridotta a icona. | Come R1, con Topics dietro altre finestre. Non verificato. | comportamento di WebKit, commento a `browser_set_visible` |
| R3 | Il popup `window.open` con dimensioni è una finestra `page-popup-N`, non un riquadro. | A mano «Accedi con Google» può funzionare; i comandi `browser_*` non raggiungono il popup, quindi la strada guidata si ferma lì. | `desktop-tauri/src-tauri/src/browser_panes.rs` (`open_page_popup`) |
| R4 | I clic e i tasti dell'agente sul riquadro nativo sono eventi sintetici (`isTrusted: false`). | Un pulsante o un controllo anti-robot può ignorarli. | `client/src/hooks/useTauriBrowser.ts`, commento sul focus hook |
| R5 | Il riquadro non imposta uno user agent suo fuori dall'emulazione mobile. | Google o la verifica di Claude possono rifiutare una webview. Da misurare, non dato per certo. | `browser_set_user_agent` |
| R6 | Nessun gestore per `alert`, `confirm`, `prompt` (né wry 0.57.1 né Topics). | `confirm()` risponde `false` senza mostrare nulla. | `wry_web_view_ui_delegate.rs` |

## 2. Prova da fare sul Mac (prima di costruire)

Helium chiuso (`pgrep -x Helium` vuoto). Annotare per ogni riga riesce o no, e l'ultima
schermata raggiunta, senza indirizzi con token, codici o cookie.

1. Claude via mail fino ad Authorize, riquadro in vista, fatto a mano.
2. Lo stesso guidato con `browser_*`, riquadro in un topic non in vista (R1, R4).
3. Lo stesso di 2 con la finestra di Topics coperta (R2).
4. «Accedi con Google», a mano (R3, R5).
5. Per 1 o 2: il token ottenuto risponde 200 su `api.anthropic.com/api/oauth/profile`.

Una verifica anti-robot che compare si lascia al titolare dell'account, senza ritentare.

Lettura dell'esito: se 1 riesce e 2 no, il problema è R1 o R4. Se 2 riesce e 3 no, è R2.
Lo script di accesso (`claude-cloud-login`) si sposta sul riquadro solo dopo che 2 è riuscita.

Per le prove non usare `request_login`: può importare la sessione da Helium e far
sembrare riuscito un accesso che nel riquadro non è mai avvenuto. Aprire la pagina con
`open_browser_pane`, su un contesto senza sessione di Claude.

L'eccezione per mail e codici di verifica è scritta in `BROWSER-LOGIN-01`.

## 3. Censimento Helium

Dentro questo repository:

| Voce | Lo usa? | Nota |
|---|---|---|
| `server/browser-chromium-sidecar.ts` | **Sì, lo avvia** | È il primo motore Chromium scelto. Chiuderlo non conta; disinstallarlo sì: si passa al successivo installato, nell'ordine Chrome, Edge, Brave, Dia, Arc, Vivaldi, Chromium. |
| `server/mcp/browser-pane-tools.ts` (`request_login`) | **Sì, da solo** | Prima di interpellare la persona cerca una sessione viva nei browser installati, Helium compreso, e la importa nel riquadro. |
| `server/integrations/chrome-cookies.ts` | Sì, quando lo chiamano | Legge i cookie di Helium per `request_login` e per l'import esplicito. |
| `server/browser-tool-spec.ts`, `server/mcp/tool-catalog.ts` | Lo nomina | Voce nell'elenco dei browser importabili. |
| `server/services/dispatch-card-price.ts` | Lo nomina | Commento sulla RAM. |

Strumenti di casa (fuori dal repository), letti sul Mac:

| Strumento | Lo usa? | Cosa gli serve |
|---|---|---|
| `leggiweb` | Sì | Copia di cookie e local storage del profilo, binario Helium in headless via CDP |
| `cercaovunque` | Sì, via `leggiweb` | Come `leggiweb`; Threads ha un profilo suo |
| `amazon-carrello` | Sì, via `leggiweb` | Sessione Amazon |
| `wa-beeper` | Sì | Apre in Helium i link che non sono di WhatsApp |
| `npm-token` | Sì | Cookie di npm, Helium headless via CDP |
| `stripe-dashboard` | Sì | Legge il database dei cookie di Helium |
| `stripe-fattura` | Sì | Avvia il binario di Helium in headless |
| `threads-sessione` | Sì | Cookie di Instagram e Meta, Helium headless |
| Finicky | Sì | Helium come browser predefinito (decisione della persona) |
| `downloads-a-temporaneo` | No | Nessun riferimento nel codice |
| `claude-plans.mjs` | Non trovato | Il file non risulta su questo Mac |

Nessuno è stato spostato. `leggiweb` sul riquadro chiede prima che il riquadro nativo si possa
guidare senza una finestra che lo mostra.

## 4. Cosa Topics non sa fare

Conteggi sul Mac (solo numeri): 0 password salvate nel browser, 23 estensioni installate, 3 siti
con scelta salvata per camera e 3 per microfono. Passkey non contate.

| Buco | Stato nel codice | Card proposta |
|---|---|---|
| Comandi agente sui popup di accesso | Mancano (R3) | Sì, se la prova 4 serve guidata |
| Riquadro visibile alla pagina durante un accesso guidato | Solo mentre l'agente lavora (R1, R2) | 6221856c |
| Passkey dei siti | L'app ha solo l'entitlement JIT, non quello da browser per le credenziali | Sì, se ci sono account solo passkey |
| Password salvate e riempimento | Nessuno | Da decidere coi conteggi |
| Estensioni | Solo nel motore Chromium di riserva, non nel riquadro nativo | Da decidere coi conteggi |
| `alert` / `confirm` / `prompt` | Mancano (R6) | Sì |
| Permessi camera e microfono | Nessun consenso per sito dentro Topics | 82eab094 |

## 5. Documenti da correggere dopo le prove

- `docs/browser-confronto-browser-veri.md`: i popup non mancano più, e la riga su camera e
  microfono non descrive il comportamento attuale.
- `TOOLS.md` della macchina (fuori dal repository): la frase «Topics non apre il popup».
