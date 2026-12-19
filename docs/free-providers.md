# Provider LLM gratuiti (verifica del 07/12/2026)

Cosa usa `free-router` (127.0.0.1:18791, codice in `~/.claude/setup/bin/free-router`) e cosa è rimasto fuori.
Ordine della catena `free-auto` = indice di intelligenza Artificial Analysis (`aa-top`, scala del 07/12).
Chiavi solo nel Portachiavi (servizio tra parentesi), mai nei file.

## Nel server

La stessa catena gira dentro il server Topics (`server/providers/free-router/`), OpenAI-compatibile su
`<server>/api/providers/endpoints/free-router/v1` (`chat/completions`, `models`, `usage`). I token si contano nel DB
(`free_router_usage`, per canale e giorno UTC) e il selettore li legge da `GET /api/providers/endpoints/free-router/usage`.
Le chiavi stanno nelle credenziali del server (`free-router-keys.json` nella cartella dei segreti, 0600):
`bun run free-router:import-keys [--secrets-dir <dir>] [--cloudflare-account <id>]` le copia una volta dal Portachiavi
(e da `openai-compatible.env` di jcode per NIM) senza stamparle. Nessun client passa da solo al router interno:
finché l'endpoint `free-router` in Impostazioni e la base OpenAI-compatibile di jcode puntano al router esterno, serve quello.

## In catena

| # | Canale | Provider · modello | AA | Limite gratuito vero | Token/giorno stimati | Addestra sui prompt | Tool | Contesto | OpenAI-compat | Fonte (data) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | gemini-3.8-flash | Google AI Studio · Gemini 3.8 Flash (`gemini`) | 30 | ~20 req/giorno per progetto | ~0,2M | No dall'UE (sì fuori da EEA/CH/UK) | sì | 1M | sì | plugsky.com/free-llm-api (19/11) |
| 2 | groq-qwen3.8-27b | Groq · qwen/qwen3.8-27b (`groq`) | 18 | 30 RPM, 1.000 RPD, 200K TPD | 0,2M | No | sì (provato) | 131K | sì | console.groq.com/docs/rate-limits via plugsky (19/11) |
| 3 | nim-nemotron-ultra | NVIDIA NIM · Nemotron 3 Ultra | 12 | trial, limiti solo in console (~40 RPM) | n.d. | Sì per ToS trial (§3.3): solo codice non riservato | sì | 128K+ | sì | build.nvidia.com FAQ (19/11) |
| 4 | kilo-nemotron-ultra | Kilo gateway · stesso modello, senza chiave | 12 | 200 req/ora | n.d. | come sopra | sì | 128K+ | sì | già in uso |
| 5 | gemini-3.5-flash-lite | Google · Gemini 3.5 Flash-Lite | 12 | ~500 req/giorno | ~2M | No dall'UE | sì | 1M | sì | come riga 1 |
| 6 | nim-nemotron-super | NVIDIA NIM · Nemotron 3 Super | ~7 | come riga 3 | n.d. | come riga 3 | sì | 128K | sì | già in uso |
| 7 | mercury-2.5 | Inception · Mercury 2.5 | ~7 | 100M una tantum (non giornalieri) | — | No | sì | 128K | sì | già in uso |
| 8 | groq-gpt-oss-120b | Groq · openai/gpt-oss-120b | 4 | 30 RPM, 1.000 RPD, 200K TPD (quota separata dalla riga 2) | 0,2M | No | sì (provato) | 131K | sì | come riga 2 |
| 9 | cf-gpt-oss-120b | Cloudflare Workers AI · @cf/openai/gpt-oss-120b (`cloudflare/agenti`) | 4 | 10.000 neuroni/giorno; l'account Armonia è Workers Paid, oltre si paga: il router si ferma a 9.000 stimati | ~0,1-0,3M | No | sì (provato) | 128K | sì | developers.cloudflare.com/workers-ai/platform/pricing (19/11) |
| 10 | glm-4.7-flash | Z.ai · GLM-4.7-Flash (`zai`) | n.d. | gratis, concorrenza 1; il 07/12 sempre 503 «overloaded», prova coi tool non ancora superata (in coda solo come ultima riserva) | n.d. | No (API terms §IV.7) | sì | 200K | sì | docs.z.ai pricing (19/11) |
| 11 | glm-4.5-flash | Z.ai · GLM-4.5-Flash | n.d. | come sopra | n.d. | No | sì | 128K | sì | già in uso |

**Token gratuiti al giorno, sommati (solo quote giornaliere pubblicate):** Groq 0,4M + Gemini ~2,2M + Cloudflare ~0,2M ≈ **2,8M token/giorno**,
più NIM/Kilo/Z.ai senza tetto pubblicato (limitati da RPM e concorrenza) e 100M una tantum di Mercury.

## Rimasti fuori

| Provider | Perché | Fonte (data) |
|---|---|---|
| OpenRouter | regola di casa: la chiave è dei prodotti | — |
| Cerebras | da ottobre 2026 solo trial da $5 con carta; la chiave esistente risponde 402 «payment required» | plugsky (19/11), prova 07/12 |
| Mistral | API solo con pay-as-you-go attivato (carta) | plugsky (19/11) |
| Cohere | trial 1.000 chiamate al mese, solo valutazione | plugsky (19/11) |
| SambaNova | free tier 20 RPD per modello (gpt-oss-120b, Gemma 4 31B, +0,4M token/giorno, non addestra), ma l'iscrizione via mail è dietro reCAPTCHA Enterprise che non si carica nel browser headless, e Google SSO non passa dalla copia del profilo; la pagina piani chiede comunque carta | docs.sambanova.ai/rate-limits (01/12) |
| AMD Token Factory | il migliore sulla carta (DeepSeek V4.1 Flash AA 29-32, GLM-5.3-Flash 28, ~$1/giorno di punti, non addestra, tool sì) ma solo sito cinese: iscrizione bloccata dal captcha a puzzle Aliyun, che rifiuta il browser headless (codici F015/F001) | amd-aim.github.io/radeon-cloud-docs (06/12) |
| Hetzner Inference | gratis solo fino all'08/12: non vale l'iscrizione | brief della card |
| GitHub Models | ritirato il 30/07/2026 | plugsky (19/11) |

## Prova

`~/.claude/setup/bin/free-router-tooltest <canale>`: diff piccolo con bug + tool `run_tests`, il modello deve chiamare il tool con
`tests/test_sum.py` e chiudere dopo il risultato. Superata il 07/12 da groq-qwen3.8-27b, groq-gpt-oss-120b, cf-gpt-oss-120b.
