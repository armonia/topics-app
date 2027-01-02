### Requirement: PERMPOL-14 - Un lavoro programmato che resta fermo dice perché a chi l'ha creato

Un agente chiedeva un lavoro acceso e leggeva solo che era nato spento: il motivo restava nel server, e nessuno riscriveva il lavoro. Con `agentJobs` su `auto`, quando un lavoro chiesto acceso senza firma resta in attesa della persona, la risposta SHALL dire perché nel campo `waitsBecause`: le parole del revisore, la destinazione che non è della proprietaria, il tetto dei lavori accesi, la policy che chiede sempre, il revisore che non ha risposto. Quando il motivo dipende da com'è scritto il lavoro, SHALL dire anche che cosa cambiare perché parta da solo.

Il motivo di un giudizio SHALL restare con il lavoro: chi lo legge più tardi lo SHALL trovare finché il lavoro aspetta. Lo strumento con cui un agente crea un lavoro e la riga di comando dei canali SHALL riportarlo, e l'avviso alla persona SHALL dire il motivo senza i consigli, che sono per l'agente. Un lavoro senza un motivo noto, e ogni lavoro con `agentJobs` su `ask`, SHALL NOT portare il campo: lì la persona li accende tutti, e non c'è niente da cambiare.

#### Scenario: il revisore ha un dubbio
- **WHEN** un agente crea un lavoro e il revisore lo segnala
- **THEN** la risposta porta le parole del revisore e che cosa cambiare, e una lettura successiva del lavoro le porta ancora

#### Scenario: un esito per un'altra persona
- **WHEN** un agente crea un lavoro che consegna a qualcuno che non è la proprietaria
- **THEN** la risposta dice che è la destinazione a fermarlo

#### Scenario: dalla riga di comando dei canali
- **WHEN** `cron add` crea un lavoro che Topics tiene fermo, o resta fermo dopo `cron enable` o una modifica
- **THEN** l'uscita resta 0, e sullo standard error si legge che il lavoro è fermo e perché

> Tests: `native/server-metering/src/schedule/tests.rs`, `native/server-app/src/wire/metering/schedule/channel_tests.rs`, `services/channels/tests/topics_cron.rs`
