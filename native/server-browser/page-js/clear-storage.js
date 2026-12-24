(async function(){
  try { localStorage.clear(); } catch(_){ /* storage blocked in this page: skip */ }
  try { sessionStorage.clear(); } catch(_){ /* storage blocked in this page: skip */ }
  try {
    var dbs = indexedDB.databases ? await indexedDB.databases() : [];
    await Promise.all(dbs.map(function(d){
      if (!d || !d.name) return null;
      return new Promise(function(res){
        var req = indexedDB.deleteDatabase(d.name);
        // Anche 'blocked': una cancellazione che aspetta un'altra connessione
        // non deve tenere fermo il dialogo. Il file su disco viene ripulito
        // comunque subito dopo.
        req.onsuccess = req.onerror = req.onblocked = function(){ res(null); };
      });
    }));
  } catch(_){ /* IndexedDB listing unsupported or blocked: skip it */ }
})();
