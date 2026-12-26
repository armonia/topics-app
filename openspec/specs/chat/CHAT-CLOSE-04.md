### Requirement: CHAT-CLOSE-04 - Passaggio dell'attesa a un'altra chat

Quando tutto ciò che una chat aspetta (solo pull request e card) è già seguito da un'altra chat
aperta, la riga SHALL proporre di passare l'attesa a quella chat, col suo nome, e archiviare. La
proposta SHALL NOT comparire se fra le attese c'è una persona, un orario o una domanda, né verso
una chat creata dal sistema, né quando l'esito di una card sveglierebbe una terza chat.

Il passaggio SHALL essere registrato in una transazione sola prima dell'archiviazione e SHALL
spostare ciò che decide chi viene svegliato (`pr_waits.session_key`, `tasks.origin_topic_id`):
l'esito SHALL svegliare la chat che riceve, una volta. Se il passaggio fallisce, niente SHALL
spostarsi, la chat SHALL NOT archiviarsi e l'errore SHALL essere visibile. «Annulla» SHALL
riaprire la chat e riportarle le attese; quelle che nel frattempo hanno già svegliato l'altra
chat SHALL essere dette, non riportate.

#### Scenario: Passaggio riuscito e annullato
- **GIVEN** due chat aperte che aspettano la stessa card
- **WHEN** la persona passa l'attesa e archivia
- **THEN** la card ha come chat d'origine quella che riceve e l'altra è archiviata
- **WHEN** preme «Annulla»
- **THEN** la chat è di nuovo aperta e la card torna sua

#### Scenario: Passaggio fallito
- **GIVEN** la stessa situazione, con il server che rifiuta il passaggio
- **THEN** la chat resta aperta, l'attesa resta sua e l'errore è a schermo
