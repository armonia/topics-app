# Meno git insieme sul server

## Perché
- Il server di produzione lanciava git su una ventina di repo nello stesso giro (ls-remote, fetch, push) e il carico del Mac saliva oltre 50, con il sistema operativo a ricontrollare firme e permessi a ogni lancio.

## Cosa cambia
- I giri sui repo (rami finiti su origin, push dei land rimasti indietro) vanno un repo alla volta, con una pausa tra l'uno e l'altro.
- Il controllo del checkout di produzione parte sfalsato rispetto al giro dei land.
- `alreadyArchived` ricorda i sì per repo e sha: un archivio non sparisce.
