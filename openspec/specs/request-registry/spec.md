# Registro richieste

## Purpose

Raccogliere richieste, decisioni e regole dai messaggi del giro notturno.

## Requirements

### Requirement: REQUEST-REGISTRY-01 Recupero della chiave dopo un timeout

L’ingest SHALL ripetere una sola volta la ricerca della chiave di un provider se il Portachiavi non risponde entro 8 secondi. Un errore di accesso SHALL essere distinguibile da una chiave assente. I messaggi di errore SHALL escludere il valore della chiave.

#### Scenario: Il Portachiavi risponde al secondo tentativo

- **GIVEN** la prima ricerca della chiave scade e la seconda restituisce la chiave
- **WHEN** `registry.py ingest --file` elabora una richiesta nuova e il provider risponde
- **THEN** l’ingest aggiunge la riga al registro ed esce con codice 0

#### Scenario: La ricerca continua a fallire

- **GIVEN** il Portachiavi restituisce un errore di accesso oppure due ricerche scadono
- **WHEN** l’ingest esaurisce i provider configurati
- **THEN** esce con codice 4, indica la causa della ricerca fallita e lascia intatto il lotto
