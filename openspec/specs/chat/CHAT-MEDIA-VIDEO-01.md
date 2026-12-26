### Requirement: CHAT-MEDIA-VIDEO-01 — Un video di un messaggio si guarda in chat, e non parte da solo

Un allegato `mp4`, `mov` o `webm` di un messaggio SHALL essere disegnato come un
lettore video con i comandi, fermo finché la persona non preme play, con l'audio
attivo quando lo preme. Il lettore NON SHALL avviarsi da solo e NON SHALL essere
silenziato. Il primo fotogramma SHALL essere caricato senza premere play, il
riquadro SHALL avere la sua altezza prima che il video arrivi, e il lettore NON
SHALL uscire dallo schermo di un telefono. Sotto il lettore SHALL restare il modo
di scaricare il file.

Un `webm` con il solo audio SHALL essere disegnato come lettore audio. Un
messaggio vocale registrato in `webm` SHALL restare il lettore dei vocali. Un
video tolto dalla pulizia SHALL restare la sua scheda con la data.

#### Scenario: un clip in un messaggio
- **GIVEN** un messaggio con `MEDIA:/percorso/clip.mp4`
- **WHEN** la chat è mostrata a 390 o a 1280 px di larghezza
- **THEN** c'è un video con i comandi, `paused` vero, `autoplay` e `muted` falsi
- **AND** il lettore sta dentro lo schermo e sotto c'è il file da scaricare

#### Scenario: la persona preme play
- **WHEN** si clicca il pulsante play del lettore
- **THEN** il tempo del video avanza e l'audio resta attivo
