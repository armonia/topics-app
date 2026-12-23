# Un ramo base mancante su origin riporta la card in Todo

Requisito: KANBAN-NODE-PUSH-01 (openspec/specs/kanban/spec.md).

Un errore «base branch '<ramo>' is not on origin» all'avvio non parcheggia la card
in backlog: torna in Todo con una nota nel thread, e riparte quando il ramo è
pubblicato. Il push del ramo portato dal primario prima del nodo è già coperto
da `dispatcher-node-branch-push`.
