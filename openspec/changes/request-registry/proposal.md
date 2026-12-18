# Registro richieste: l'errore di estrazione nomina ogni provider

## Perché
- Il giro notturno del 18/12/2026 è fallito per quota giornaliera finita. L'errore citava solo Groq: Gemini, già escluso in un lotto precedente, veniva saltato senza lasciare il suo motivo.

## Cosa cambia
- Gemini non viene più escluso per il resto del giro da un timeout o da una risposta non valida (solo quota o errore HTTP): prima ogni lotto finiva su Groq e ne esauriva la quota.
- L'errore finale di estrazione include il motivo di ogni provider escluso nel giro (`tools/request-registry/registry.py`).

## Barra
- `python3 -m unittest discover -s tools/request-registry/tests` esce 0.
