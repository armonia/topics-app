# Tasks

## 0. Specifica (questa card, bc16fce8)
- [x] 0.1 Passata sull'app vera a 1440 e 375, tavola con ogni difetto (`tavola-1440.png`, `tavola-375.png`, foto intere in `evidence/`)
- [x] 0.2 Un requisito con scenario per ciascuno dei punti 1-12 e per ogni difetto della passata
- [x] 0.3 Registro delle segnalazioni (`usability-reports.json`)
- [x] 0.4 Proposta di criterio di usabilità per spec-flow (`spec-flow-D24-usability.md`)
- [x] 0.5 Rilettura dei messaggi di Attilio degli ultimi 7 giorni nel DB vivo: nessuna segnalazione grafica nuova su topics-app
- [x] 0.6 PR su `armonia/spec-flow` con D24: ramo `usability-d24`, PR #37 (https://github.com/armonia/spec-flow/pull/37)
- [x] 0.7 Sottocard create con parent bc16fce8: abcf591b, 67b79973, 95e14847, 417e8c5e, 6bf531bb

## 1. Chat: il turno e le sue azioni (sottocard «chat-turno»)
- [ ] 1.1 CHAT-USAB-01 testata del turno
- [ ] 1.2 CHAT-USAB-02 comando in cima e spiegazione all'hover
- [ ] 1.3 CHAT-USAB-03 anteprima dei percorsi
- [ ] 1.4 CHAT-USAB-04 ragionamento al suo posto, aperto
- [ ] 1.5 CHAT-USAB-07 linea del sotto-agente
- [ ] 1.6 CHAT-USAB-09 primo clic sul riepilogo
- [ ] 1.7 CHAT-USAB-12 toolbar nel perimetro del messaggio
- [ ] 1.8 CHAT-USAB-13 azioni su un livello

## 2. Chat: numeri, lingua, 375 (sottocard «chat-dettagli»)
- [x] 2.1 CHAT-USAB-05 riga dei metadati sempre visibile e coerente
- [x] 2.2 CHAT-USAB-10 una lingua sola
- [x] 2.3 CHAT-USAB-11 una durata sola (barra «4m 12s» con title «Durata del turno: dalla richiesta all'ultima uscita», gruppo «in strumenti 1m 29s»; `evidence/prima-dopo-1440.jpg`)
- [x] 2.4 CHAT-USAB-15 righe intere a 375 (durate e costi misurati dentro 375, nessuno tagliato: `evidence/chat-measurements.json`, `evidence/prima-dopo-375.jpg`)
- [x] 2.5 CHAT-USAB-16 «vai in fondo» fuori dal testo
- [x] 2.6 CHAT-USAB-17 composer a 375 (segnaposto «Messaggio…» su una riga; modello «Automatico» intero al posto di «Automatico…», nome completo nel title e nel menu)
- [x] 2.7 CHAT-USAB-18 numeri con etichetta

## 3. Tab e testata (sottocard «tab»)
- [x] 3.0 Fonti degli indicatori per tab e piano di caduta delle larghezze (`tab-indicators.md`, residuo di 95e14847)
- [ ] 3.1 LAYOUT-USAB-01 stima prima → dopo
- [ ] 3.2 LAYOUT-USAB-02 titolo che usa lo spazio
- [ ] 3.3 LAYOUT-USAB-03 breadcrumb dei sotto-livelli
- [ ] 3.4 LAYOUT-USAB-04 indicatori sulle tab
- [ ] 3.5 LAYOUT-USAB-06 titolo fuori dal pulsante a 375
- [ ] 3.6 LAYOUT-USAB-07 la testata dice il topic
- [ ] 3.7 LAYOUT-USAB-10 numeri per stato sulla tab della board di progetto (punto 14)
- [ ] 3.8 LAYOUT-USAB-11 conteggio di colonna che dice il filtro
- [ ] 3.9 LAYOUT-USAB-12 filtri della board interi a 375

## 4. Sidebar (sottocard «sidebar»)
- [ ] 4.1 LAYOUT-USAB-05 tre tile uguali
- [ ] 4.2 LAYOUT-USAB-08 ora sulla riga del titolo
- [ ] 4.3 LAYOUT-USAB-09 figlio sotto il genitore

## 5. File (sottocard «file»)
- [ ] 5.1 FILES-USAB-01 aprire un file apre una tab
- [ ] 5.2 CHAT-USAB-08 file modificati: base e azioni
- [ ] 5.3 CHAT-USAB-14 il riepilogo si apre verso il basso
