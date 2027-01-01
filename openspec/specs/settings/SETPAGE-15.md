### Requirement: SETPAGE-15 — Le impostazioni si portano su un altro computer con un file

La sezione Aiuto e versione SHALL avere, fra le scorciatoie e «Serve una mano?», le
voci Esporta e Importa. Il file SHALL essere JSON con un nome di formato e una
versione, e SHALL contenere soltanto tema, testo, densità, larghezza della chat,
lingua, colonna e tab, avvisi per tipo e suoni scelti, fornitore, modello e sforzo
predefiniti, limiti e pulizie. Chiavi, accessi, sessioni, account, calendario, posta,
link del profilo, persone e dispositivi, e ciò che è di un computer solo (cartelle,
progetti silenziati, limiti per progetto, siti tenuti accesi, larghezza della colonna,
il suono caricato) non SHALL entrarci né poter essere impostati da un file.

Importando SHALL comparire l'elenco «adesso, dopo» delle sole voci diverse, ognuna con
la spunta, e niente SHALL cambiare prima di «Applica»; «Annulla» SHALL poi rimettere
tutto com'era. Ciò che il file non nomina resta. Le voci sconosciute e i valori non
ammessi per tipo, intervallo o scelta SHALL essere saltati e detti. Ciò che fa
cancellare o spendere di più SHALL arrivare non spuntato, con il motivo. Se il file usa
un suono caricato che qui non c'è, l'elenco SHALL dirlo prima di applicare, e si userà
«Classico». Un file troppo grande o illeggibile SHALL avere una frase che dice cosa fare.

Le scritture SHALL essere raggruppate: una sola per gli avvisi e una sola per le
impostazioni del server. Se una viene rifiutata, sul dispositivo non SHALL cambiare
niente di ciò che vive lì.

#### Scenario: Esporto, cambio, importo, annullo
- **GIVEN** un file esportato
- **WHEN** cambio il testo e importo il file
- **THEN** vedo «adesso, dopo» del solo testo e il testo resta com'è
- **AND** dopo «Applica» è quello del file, e «Annulla» lo rimette com'era

#### Scenario: Un file che chiede di più
- **GIVEN** un file che accende la pulizia degli allegati e nomina una cartella
- **WHEN** lo scelgo
- **THEN** la pulizia è non spuntata col motivo, e la cartella è detta fra le voci saltate
