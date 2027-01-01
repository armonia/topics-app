### Requirement: NOTIF-ROUTE-07 — «Decidi tu» può risuonare finché la persona non risponde

Per il solo tipo `decide` una persona SHALL poter chiedere che l'avviso risuoni ogni 2, 5 o
15 minuti finché la domanda è aperta. Senza una scelta NON SHALL risuonare: chi non tocca
niente sente ciò che sentiva. La scelta SHALL essere il campo `sound.againMin` (`null`, 2, 5,
15) delle preferenze di NOTIF-ROUTE-02; un altro tipo o un altro valore SHALL ricevere 400. La
pagina «Notifiche» SHALL avere la riga «Ripeti «Decidi tu»» quando il tipo scelto è quello, e
dire se suona solo al primo avviso o finché non si risponde, al massimo per un'ora.

Le domande aperte SHALL essere quelle dello stato di attenzione (`needs-you`), mai un secondo
elenco. La ripetizione SHALL fermarsi quando la domanda ha risposta da qualunque dispositivo,
viene ritirata o si chiude in altro modo; averla solo vista non basta. Più domande aperte
SHALL fare un suono solo per giro, contato dall'ultimo avviso. Il giro SHALL tacere quando
tacerebbe il primo avviso (ore di silenzio, suono o canale computer spento, chat o progetto
silenziati), e un giro taciuto NON SHALL essere recuperato. Dopo un'ora dal primo avviso di
una domanda, per lei NON SHALL suonare più niente. L'inizio della domanda e l'ultimo giro
SHALL stare nel database: un riavvio non riparte da zero, e più giri persi valgono al massimo
un suono, solo se il giro è dovuto. I due server (Bun e Rust) SHALL comportarsi allo stesso
modo.

Il giro SHALL essere un suono e basta, sul computer, in una finestra sola: nessun banner e
nessuna spinta al telefono.

#### Scenario: chi non tocca niente
- **GIVEN** una persona senza `againMin`
- **WHEN** una domanda resta aperta
- **THEN** SHALL suonare solo il primo avviso

#### Scenario: rispondo dal telefono
- **GIVEN** la ripetizione ogni 5 minuti e una domanda che ha già risuonato
- **WHEN** rispondo da un altro dispositivo, o l'agente ritira la domanda
- **THEN** il computer NON SHALL risuonare più per quella domanda

#### Scenario: tre domande insieme
- **GIVEN** tre domande aperte
- **WHEN** arriva un giro
- **THEN** SHALL suonare una volta

#### Scenario: la notte
- **GIVEN** le ore di silenzio dalle 22 alle 8 valide anche per «Decidi tu»
- **WHEN** un giro cade in quelle ore
- **THEN** NON SHALL suonare, e alle 8 NON SHALL recuperare i giri persi

#### Scenario: un'ora dopo
- **GIVEN** una domanda senza risposta da più di un'ora
- **THEN** NON SHALL risuonare

#### Scenario: il server riparte
- **GIVEN** il server rimasto giù per quattro giri di una domanda ancora aperta
- **WHEN** torna
- **THEN** SHALL suonare una volta sola, e il giro dopo SHALL contare da lì

#### Scenario: due finestre aperte
- **WHEN** un giro arriva a due finestre dello stesso computer
- **THEN** SHALL suonare una sola, senza banner
