## ADDED Requirements

### Requirement: MACHINE-37 — Il bilanciatore prezza le card sul peso misurato

Quando almeno una card di questa macchina è stata pesata, il prezzo di una card in più SHALL essere il 90° percentile dei picchi misurati, senza minimo né tetto fissi. La riserva di una card già pesata SHALL essere il suo picco meno la lettura attuale del suo albero. Senza nessuna misura SHALL valere il listino.

#### Scenario: card leggere misurate
- **GIVEN** cinque card con picco misurato di circa 0,2 GB
- **WHEN** il cancello prezza una card in più
- **THEN** il prezzo è sotto 0,5 GB e non 4 GB

#### Scenario: card pesanti misurate
- **GIVEN** tre card con picco misurato di 9, 10 e 11 GB
- **WHEN** il cancello prezza una card in più
- **THEN** il prezzo supera 10 GB e non è tagliato a 6 GB

#### Scenario: avvio a freddo
- **GIVEN** nessuna card ancora pesata
- **WHEN** il cancello prezza una card in più
- **THEN** vale il listino

### Requirement: MACHINE-38 — Il peso vivo di ogni card si vede

La capacità di dispatch SHALL portare per ogni card con un albero misurato la memoria attuale e il picco, e la card in corso SHALL mostrarli.

#### Scenario: chip sulla card
- **GIVEN** una card con 142 MB attuali e picco di 310 MB
- **WHEN** la board disegna la card in corso
- **THEN** il chip mostra `142 MB` e il suo titolo il picco `310 MB`
