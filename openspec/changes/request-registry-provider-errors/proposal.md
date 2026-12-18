# Registro richieste: il provider non viene escluso per un solo lotto andato male

## Perché
- Un timeout o una risposta non valida di Gemini lo escludeva per tutto il giro: ogni lotto successivo finiva su Groq e ne esauriva la quota giornaliera.

## Cosa cambia
- Solo quota esaurita o errore HTTP escludono un provider per il resto del giro (`tools/request-registry/registry.py`).

## Barra
- `python3 -m unittest discover -s tools/request-registry/tests` esce 0.
