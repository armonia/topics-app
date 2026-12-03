# T2 Memoria in un sistema solo

Requisiti: CTX-MEM-01, CTX-MEM-02, CTX-MEM-03. Barra: le righe T2 di `../specs/acceptance.md`.

## Da dove si parte
- `server/memory/stores.ts` già trova i depositi (cartella di memoria di ogni agente, memorie di progetto di Claude Code), legge indice e schede, cerca, scrive e archivia con copia. Sistema › Memorie li mostra.
- Su una macchina tipica girano anche, fuori da Topics: un servizio di memoria esterno agganciato a nove eventi degli hook (cattura, profilo, consegne fra sessioni), un richiamo per prompt via hook, un indice di ricerca su una porta locale. Si sovrappongono: lo stesso fatto arriva due volte, o arriva alla sessione sbagliata.
- Guasto visto: un passaggio di consegne legato al repo, con più sessioni nello stesso repo, è arrivato a una sessione estranea e si è consumato lì.

## Cosa si fa
1. **Ruolo per deposito** in configurazione (`memory-stores.json` già letto da `readMemoryStoresConfig`): `source`, `reader`, `index`, `retired`. Default: le memorie di Topics e quelle di progetto `source`; un deposito sconosciuto `reader`. Sistema › Memorie mostra il ruolo; Salute segnala un `reader` che inietta testo in un avvio (lo vede T1: uno strato `hooks` che viene da un sistema non fonte).
2. **Richiamo da una rotta**: `GET /api/memory-stores/recall?q=&session=` sui soli `source`, con un tetto di caratteri; un hook di esempio generico nel repo (`scripts/hooks/memory-recall`) che la chiama. I richiami esterni si spengono quando questo è attivo (sull'istanza, non nel repo).
3. **Passaggio di consegne**: tabella `handoffs (id, from_session, to_session, to_card, body, created_at, delivered_at, delivered_to)`; `POST /api/handoffs` e `GET /api/handoffs/next?session=&card=` che consegna solo per id esatto, una volta. Un hook di avvio generico chiede quello per la propria sessione (ripresa) o card (variabile d'ambiente che Topics già passa alle sessioni delle card). Migration con copia del DB prima (il DB vivo si crea in pochi secondi).
4. **Indice oltre il 60%**: problema di Salute per ogni deposito il cui indice supera il 60% di 25.000 caratteri o di 200 righe, con il link al deposito.
5. **Ritiro**: un sistema `retired` si archivia (cartella dati spostata in un archivio con la data, hook tolti dalle impostazioni con copia), mai cancellato.

## Fuori
- Riscrivere il servizio di memoria esterno: si cambia il suo ruolo, non il suo codice.
- Migrare il contenuto storico dei sistemi esterni dentro Topics: si decide dopo la misura d'uso (chi legge davvero cosa) che questa traccia raccoglie per prima.
