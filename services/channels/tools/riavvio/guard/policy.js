// policy finta per la misura dei riavvii: nessun sandbox, shim in una cartella temporanea (mai quella vera di group-guard)
// ESM per il package.json accanto, come la vera in openclaw-group-guard: senza, sotto ~/.claude vince {"type":"commonjs"} di ~/.claude/package.json e l'import fallisce
import os from "node:os";
import path from "node:path";
export const SHIM_DIR = path.join(os.tmpdir(), "jc-riavvio-shim");
export function seatbeltProfile() { return "(version 1)\n(allow default)\n"; }
export function readDenied() { return false; }
