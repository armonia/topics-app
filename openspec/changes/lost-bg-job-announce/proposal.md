# Lavoro in background perso: mai il silenzio

## Perché
- Due lavori in background sono andati persi in 14 giorni senza che nessuno lo dicesse in chat: il giro in più all'agente poteva chiudersi con NO_REPLY o non partire.

## Cosa cambia
- Il tick, trenta minuti dopo la perdita, scrive nella chat d'origine che il lavoro è senza notizie e che non è stato rilanciato, se nessuno ne ha parlato (una volta sola, mai di notte fuori dal privato del proprietario).

## Prova
- `cargo test --test tick` in `services/channels`: `a_lost_job_whose_agent_stays_silent_is_announced_in_its_chat_once`.
