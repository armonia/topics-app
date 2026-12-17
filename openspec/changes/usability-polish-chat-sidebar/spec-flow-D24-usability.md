# Proposta per `armonia/spec-flow` — D24 Usabilità (regole controllabili)

> **Stato:** PR aperta su `armonia/spec-flow`: https://github.com/armonia/spec-flow/pull/37 (`STANDARD.md`).
> Nata dalla card bc16fce8 (rifinitura usabilità di topics-app, segnalazioni di Attilio del
> 17/12/2026: «mi aspetto grosse cose, con cui definire un criterio grosso di usabilità da parte
> dei nostri software, che magari può essere in specflow stesso»).
> Il testo è applicato a `STANDARD.md` sul ramo `usability-d24` di `armonia/spec-flow` (commit
> pushato il 17/12); lì il livello è ROADMAP finché `check-usability.ts` non esiste, e c'è la
> regola C24 per gli autori. Questo file resta come copia di lavoro.

## Dove va

1. Una riga nuova nella *Master table* di §1, in uno strato nuovo **U — Usabilità**, dopo lo
   strato **E**.
2. Una sezione nuova **§9. Usabilità** (testo sotto), prima dell'Appendice.
3. In §4 la chiave di config `usability` (sotto).

## Riga per la Master table

| ID | Dimensione | Definizione operativa (invariante / misura) | Enforcement | Livello |
|----|-----------|---------------------------------------------|-------------|---------|
| **U — Usabilità** |
| D24 | Usabilità (ogni schermata, ogni segnalazione) | D20 prova che i pezzi vengono dal design system, D8 che lo stato si salva: nessuno dei due dice se una persona **capisce** quello che vede. D24 traduce l'usabilità in **regole misurabili sul DOM renderizzato** (U1–U12, §9), eseguite a 375 e 1440 px su ogni schermata chiave con dati di esempio realistici, più un **registro delle segnalazioni**: ogni segnalazione grafica di chi usa il prodotto ha un id, un requisito che la chiude e una prova prima/dopo, o è aperta con card. Cricchetto come D20 (`known` per schermata: il debito di oggi non blocca, un difetto nuovo sì, uno chiuso va tolto dalla lista). D24 garantisce che le regole scritte siano rispettate e che nessuna segnalazione si perda, non che il prodotto piaccia (quello resta all'occhio). | `check-usability.ts` (regole U1–U12 su pagine Playwright fornite dal consumer) · `check-usability --reports` (registro segnalazioni ⊆ requisiti ∪ aperte-con-card) | **BLOCCANTE (PR)** dove `usability` è configurato (senza config o senza schermate, exit 2) |

## §9. Usabilità

Un'interfaccia è usabile quando chi la guarda capisce **cosa è successo, chi l'ha fatto, quanto è
costato e cosa può fare adesso**, senza aprire niente e senza indovinare. Le regole sotto sono
scritte per essere **misurate da un programma** su una pagina vera: ognuna ha la sua prova. Una
regola che non si può misurare non sta qui, sta in DESIGN.md.

### 9.1 Le regole

| # | Regola | Come si misura (sul DOM a 375 e 1440 px) |
|---|--------|-------------------------------------------|
| U1 | **Ogni blocco di lavoro dice chi, cosa, quanto, esito.** Un turno, un sotto-agente, un job, un processo mostrano nella testata: l'agente o il modello per nome leggibile (mai l'id grezzo), cosa stava facendo (titolo o primo comando), la durata, l'esito. | Ogni elemento marcato `data-usability="work-block"` contiene figli con `data-usability-field` = `who`, `what`, `duration`, `outcome`, tutti non vuoti e visibili. Un id grezzo (regex `^[a-z]+-[a-z0-9-]+-\d{8}$`, uuid) nel campo `who` è rosso. |
| U2 | **Niente troncamento cieco.** Un testo tagliato (ellissi, `line-clamp`, `overflow:hidden` con contenuto più largo) ha il testo intero a un hover o a un tap di distanza. | Per ogni elemento con `scrollWidth > clientWidth` e `text-overflow: ellipsis` (o `-webkit-line-clamp`): ha `title`, `aria-label` completo, o `aria-describedby` verso un tooltip. Altrimenti rosso. |
| U3 | **Ciò che è tecnico si spiega da solo.** Un comando di shell, un percorso di file, una sigla, un numero senza unità hanno una spiegazione all'hover (cosa fa il comando, anteprima del file con «apri» e «vai alla cartella», unità e significato del numero). | Ogni elemento `data-usability="command"`, `"path"`, `"metric"` ha un tooltip/popover raggiungibile da hover **e** da focus da tastiera (`aria-describedby` o `aria-haspopup`); il popover di un `path` contiene almeno le azioni `open` e `reveal`. |
| U4 | **I cambiamenti si mostrano come prima → dopo.** Una stima rivista, un limite cambiato, un piano aggiornato mostrano il valore di prima, quello di adesso e, dove c'è, il progresso attuale rispetto al nuovo valore; mai solo la parola «rivista». | Un elemento `data-usability="revision"` contiene `before`, `after` (e `progress` dove il dato esiste). Lint statico: le chiavi i18n che contengono «rivist», «aggiornat», «revised», «updated» usate da sole (senza segnaposto di valore) sono rosse. |
| U5 | **Ogni confronto dice rispetto a cosa.** Un diff, un «N file modificati», una variazione percentuale dichiarano la base (ramo, commit, cartella, istante) e cosa si può fare con il risultato (unire, scartare, aprire). | `data-usability="diff-summary"` ha un figlio `base` non vuoto e almeno un'azione; il testo della base non è un percorso temporaneo nudo (`/tmp/…`) senza etichetta. |
| U6 | **Le informazioni secondarie non rubano spazio fisso.** Barre di metadati (ora relativa, token, costo), pulsanti «copia», «originale», «riprova» compaiono all'hover/focus su desktop; su touch sono in un menu o a un tap. Quello che serve per capire (U1) resta sempre visibile. | Su `(hover: hover)`: gli elementi `data-usability="secondary"` hanno opacità 0 o `visibility:hidden` finché il blocco non è in hover/focus-within. Su `(pointer: coarse)`: gli stessi sono raggiungibili (un target ≥ 44px che li mostra). |
| U7 | **Il contenuto importante non si nasconde dietro un clic.** Il ragionamento di un modello, l'errore di un comando, l'esito di un test sono aperti di default quando sono l'ultima cosa successa o sono brevi; si chiudono da soli quando il turno è finito e sono lunghi. | Al render di un turno in corso, `data-usability="reasoning"` ha `aria-expanded="true"`. A turno finito con più di N righe (config), `false`. |
| U8 | **Uno stesso oggetto si apre nello stesso modo da ogni punto.** Un file, un processo, un agente si aprono nello stesso contenitore (es. una tab) dalla sidebar, dalla chat, dalla palette. | Test di contratto: per ogni tipo dichiarato in `usability.openTargets`, l'apertura da ogni punto d'ingresso dichiarato produce lo stesso `data-usability-container`. |
| U9 | **Dove sei si legge in alto, e si clicca.** Ogni vista annidata (sotto-argomento, cartella, sotto-agente) ha un breadcrumb interattivo con lo stesso componente in tutta l'app. | Le viste di profondità ≥ 2 hanno un `nav[aria-label]` con `data-usability="breadcrumb"`, ogni segmento tranne l'ultimo è un link/pulsante; un solo componente sorgente (statico: import unico). |
| U10 | **Lo spazio disponibile si usa, quello che manca si cede in ordine.** Titoli di tab, barre di stato e indicatori (git, processi, budget) si adattano allo spazio: prima si mostrano tutti, poi cadono i meno importanti in un ordine dichiarato; mai una larghezza fissa che taglia un titolo mentre accanto c'è spazio vuoto. | A 1440 px: nessun titolo di tab troncato (U2) se la barra ha spazio libero ≥ della parte tagliata. Gli indicatori `data-usability-priority` spariscono in ordine crescente di priorità al restringersi (misurato a 1440, 1024, 768, 375). |
| U11 | **Allineamento e ritmo.** Controlli fratelli di un gruppo (una colonna di pulsanti, una toolbar) hanno la stessa altezza, sono allineati sullo stesso asse e distanziati con un passo del design system. | Per ogni `[role=toolbar]`, `[data-usability="group"]`: altezze uguali (±1px), stessa x (colonna) o stessa y del centro (riga), spaziature uguali e multiple del passo di DESIGN.md. |
| U12 | **Una segnalazione non si perde.** Ogni segnalazione grafica di chi usa il prodotto finisce nel registro con id, data, testo originale, e o un requisito che la chiude con prova prima/dopo (375 e 1440) o una card aperta. | `check-usability --reports`: `reports ⊆ (closedBy ∪ openCard)`; il requisito citato esiste nelle spec; le immagini prima/dopo esistono. Una segnalazione segnata «fatta» senza immagine «dopo» è rossa. |

Le regole si sommano a quelle che spec-flow già misura sulle schermate (scroll laterale, target da
dito, sovrapposizioni, nome accessibile, safe area: `tests/visual/invariants.ts` nel progetto di
riferimento). Le marcature `data-usability*` sono il contratto fra il consumer e il controllo:
dove il consumer non marca un blocco, il controllo non lo vede, e per questo ogni schermata
dichiara in config i blocchi che **deve** trovare (una marcatura tolta è rossa, non un verde a
vuoto).

### 9.2 Config (in §4)

```jsonc
"usability": {
  "screens": "tests/usability/screens.ts",      // esporta le pagine Playwright da misurare, con dati di esempio
  "widths": [375, 1440],
  "expect": { "chat": ["work-block", "reasoning", "diff-summary"], "sidebar": ["group"] },
  "reasoningAutoCollapseLines": 12,
  "openTargets": { "file": ["sidebar", "chat", "palette"], "process": ["sidebar", "chat"] },
  "reports": "openspec/usability-reports.json",  // registro delle segnalazioni (U12)
  "known": "tests/usability/known.json"          // cricchetto per schermata
}
```

### 9.3 Come si verifica

`spec-flow check-usability` apre ogni schermata di `screens` a ogni larghezza, esegue U1–U11 sul
DOM e confronta i difetti con `known` (un difetto nuovo è rosso, uno elencato che non scatta più è
rosso finché non si toglie la riga). `--reports` controlla il registro (U12). Exit 0 in regola · 1
con l'elenco (schermata, larghezza, regola, selettore, misura) · 2 se non ha misurato (niente
config, niente schermate, una schermata che non si apre).

Il controllo prova che le regole scritte valgono sul DOM vero; non prova che la scelta di cosa
mettere in testata sia quella giusta, né che un tooltip sia scritto bene (quello resta alla
revisione e all'occhio di chi usa il prodotto, ed è per questo che U12 c'è).
