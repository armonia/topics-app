# Larghezza delle tab secondo il nome, e numeri sulla tab di progetto

## Why
Solo la tab in primo piano si adattava al nome: le altre restavano a 150 px e il
nome si tagliava. I numeri di un progetto si leggevano solo aprendolo.

## What Changes
- Ogni tab è larga quanto il suo nome, con la stretta che parte dalle meno usate (LAYOUT-TABS-01).
- La tab di un progetto porta git, processi, file aperti e budget quando c'è spazio (LAYOUT-TABS-02).
- LAYOUT-42 aggiornato sulle nuove larghezze.

## Impact
Il telefono non cambia. Una tab non fa partire letture per sé: scrive ciò che l'app o il server sanno già,
con una sola lettura `GET /api/git/known` (nuova, nei due server) e una `GET /api/scripts` per pagina.
