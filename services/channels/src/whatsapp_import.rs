//! La sessione WhatsApp di OpenClaw (Baileys, una cartella di file JSON) diventa lo store di whatsapp-rust:
//! stesso dispositivo collegato, nessun nuovo abbinamento. Si portano le chiavi del dispositivo, le prekey,
//! le chiavi dell'app state e la mappa numero ↔ id anonimo. Le sessioni Signal coi contatti no: il formato di
//! libsignal-node non ha un equivalente, e la prima risposta di ciascuno le ricostruisce con le ricevute di riprova.
//! Si legge una copia presa a OpenClaw fermo: due processi sulla stessa sessione si buttano fuori a vicenda.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
use whatsapp_rust::Jid;
use whatsapp_rust::store::SqliteStore;
use whatsapp_rust::store::traits::{AppStateSyncKey, AppSyncStore, DeviceStore, LidPnMappingEntry, ProtocolStore, SignalStore};
use whatsapp_rust::wacore::libsignal::protocol::{KeyPair, PrivateKey, PublicKey};
use whatsapp_rust::wacore::store::Device;
use whatsapp_rust::wacore::store::device::account_serde;

#[derive(Debug, Default, serde::Serialize)]
pub struct ImportSummary {
    #[serde(alias = "numero")]
    pub number: String,
    pub prekey: usize,
    #[serde(alias = "chiavi_app_state")]
    pub app_state_keys: usize,
    #[serde(alias = "mappe_lid")]
    pub lid_mappings: usize,
}

/// Un Buffer salvato da Baileys: `{type:'Buffer', data:'base64'}`, nelle versioni vecchie `data` è un array.
fn buf(v: &Value) -> Result<Vec<u8>, String> {
    match v.get("data").unwrap_or(v) {
        Value::String(s) => STANDARD.decode(s).map_err(|e| e.to_string()),
        Value::Array(a) => a.iter().map(|x| x.as_u64().map(|n| n as u8).ok_or_else(|| "byte non valido".to_string())).collect(),
        _ => Err("buffer mancante".into()),
    }
}

fn field<'a>(v: &'a Value, k: &str) -> Result<&'a Value, String> {
    v.get(k).filter(|x| !x.is_null()).ok_or_else(|| format!("manca {k}"))
}

/// Baileys salva la chiave pubblica senza il byte di tipo davanti (32 byte); libsignal la vuole con.
fn key_pair(v: &Value) -> Result<KeyPair, String> {
    let private = PrivateKey::deserialize(&buf(field(v, "private")?)?).map_err(|e| e.to_string())?;
    let raw = buf(field(v, "public")?)?;
    let public = PublicKey::from_djb_public_key_bytes(if raw.len() == 33 { &raw[1..] } else { &raw }).map_err(|e| e.to_string())?;
    // una chiave pubblica che non viene dalla privata vuol dire file letti male: meglio fermarsi qui che al primo messaggio
    if private.public_key().map_err(|e| e.to_string())? != public {
        return Err("chiave pubblica e privata non combaciano".into());
    }
    Ok(KeyPair::new(public, private))
}

// protobuf scritto a mano: tre tipi di campo, e così non si dipende dai nomi generati da waproto
fn varint(out: &mut Vec<u8>, mut n: u64) {
    while n >= 0x80 {
        out.push((n as u8) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}
fn pb_uint(out: &mut Vec<u8>, tag: u32, n: u64) {
    varint(out, (tag as u64) << 3);
    varint(out, n);
}
fn pb_bytes(out: &mut Vec<u8>, tag: u32, b: &[u8]) {
    varint(out, ((tag as u64) << 3) | 2);
    varint(out, b.len() as u64);
    out.extend_from_slice(b);
}

fn read_json(p: &Path) -> Result<Value, String> {
    serde_json::from_str(&std::fs::read_to_string(p).map_err(|e| format!("{}: {e}", p.display()))?).map_err(|e| format!("{}: {e}", p.display()))
}

fn device_from(creds: &Value) -> Result<Device, String> {
    let mut d = Device::new();
    let me = field(creds, "me")?;
    d.pn = Some(field(me, "id")?.as_str().ok_or("me.id")?.parse::<Jid>().map_err(|e| format!("me.id: {e:?}"))?);
    d.lid = me.get("lid").and_then(Value::as_str).map(|s| s.parse::<Jid>()).transpose().map_err(|e| format!("me.lid: {e:?}"))?;
    d.push_name = me.get("name").and_then(Value::as_str).unwrap_or_default().into();
    d.registration_id = field(creds, "registrationId")?.as_u64().ok_or("registrationId")? as u32;
    d.noise_key = key_pair(field(creds, "noiseKey")?)?;
    d.identity_key = key_pair(field(creds, "signedIdentityKey")?)?;
    let spk = field(creds, "signedPreKey")?;
    d.signed_pre_key = key_pair(field(spk, "keyPair")?)?;
    d.signed_pre_key_id = field(spk, "keyId")?.as_u64().ok_or("signedPreKey.keyId")? as u32;
    d.signed_pre_key_signature = buf(field(spk, "signature")?)?.try_into().map_err(|_| "firma della signed prekey non da 64 byte")?;
    if !d.identity_key.public_key.verify_signature(&d.signed_pre_key.public_key.serialize(), &d.signed_pre_key_signature) {
        return Err("la firma della signed prekey non torna con la chiave d'identità".into());
    }
    let adv = field(creds, "advSecretKey")?;
    d.adv_secret_key = match adv {
        Value::String(s) => STANDARD.decode(s).map_err(|e| e.to_string())?,
        v => buf(v)?,
    }
    .try_into()
    .map_err(|_| "advSecretKey non da 32 byte")?;
    let acc = field(creds, "account")?;
    let mut pb = vec![];
    for (tag, k) in [(1, "details"), (2, "accountSignatureKey"), (3, "accountSignature"), (4, "deviceSignature")] {
        if let Some(v) = acc.get(k).filter(|x| !x.is_null()) {
            pb_bytes(&mut pb, tag, &buf(v)?);
        }
    }
    d.account = Some(Arc::new(account_serde::from_bytes(&pb).map_err(|e| format!("account: {e:?}"))?));
    d.next_pre_key_id = creds.get("nextPreKeyId").and_then(Value::as_u64).unwrap_or(1) as u32;
    d.first_unupload_pre_key_id = creds.get("firstUnuploadedPreKeyId").and_then(Value::as_u64).unwrap_or(1) as u32;
    d.server_has_prekeys = d.first_unupload_pre_key_id > 1;
    d.edge_routing_info = creds.get("routingInfo").filter(|v| !v.is_null()).map(buf).transpose()?;
    d.props_hash = creds.get("lastPropHash").and_then(Value::as_str).map(Into::into);
    Ok(d)
}

/// `dir` è una copia della cartella di Baileys; `db` non deve esistere: non si mescola con una sessione già nostra.
pub async fn import_store(dir: &Path, db: &Path) -> Result<ImportSummary, String> {
    if db.exists() {
        return Err(format!("{} esiste già: lo store si crea da zero", db.display()));
    }
    let creds = read_json(&dir.join("creds.json"))?;
    if creds.get("registered") == Some(&Value::Bool(false)) && creds.get("account").is_none() {
        return Err("la sessione di Baileys non è abbinata".into());
    }
    let device = device_from(&creds)?;
    let mut r = ImportSummary { number: device.pn.as_ref().map(|j| j.user.to_string()).unwrap_or_default(), ..Default::default() };

    let store = SqliteStore::open(db.to_str().ok_or("percorso non valido")?).await.map_err(|e| e.to_string())?;
    let first_unuploaded = device.first_unupload_pre_key_id;
    DeviceStore::save(&store, &device).await.map_err(|e| e.to_string())?;
    // riletto dalla libreria stessa: se non torna l'identità, il primo avvio la scarterebbe e chiederebbe un abbinamento
    let back = DeviceStore::load(&store).await.map_err(|e| e.to_string())?.ok_or("dispositivo non salvato")?;
    if back.identity_key.public_key != device.identity_key.public_key || back.pn != device.pn || back.account.is_none() {
        return Err("lo store riletto non combacia con la sessione di Baileys".into());
    }

    let mut lids = vec![];
    let now = chrono::Utc::now().timestamp();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".json")) else { continue };
        if let Some(id) = name.strip_prefix("pre-key-").and_then(|s| s.parse::<u32>().ok()) {
            let kp = key_pair(&read_json(&path)?)?;
            let mut rec = vec![];
            pb_uint(&mut rec, 1, id as u64);
            pb_bytes(&mut rec, 2, &kp.public_key.serialize());
            pb_bytes(&mut rec, 3, kp.private_key.serialize());
            store.store_prekey(id, &rec, id < first_unuploaded).await.map_err(|e| e.to_string())?;
            r.prekey += 1;
        } else if let Some(enc) = name.strip_prefix("app-state-sync-key-") {
            // il nome del file è l'id in base64, con «/» scritto «__» perché sia un nome valido
            let key_id = STANDARD.decode(enc.replace("__", "/")).map_err(|e| format!("{name}: {e}"))?;
            let v = read_json(&path)?;
            let mut fp = vec![];
            if let Some(f) = v.get("fingerprint") {
                if let Some(n) = f.get("rawId").and_then(Value::as_u64) {
                    pb_uint(&mut fp, 1, n);
                }
                if let Some(n) = f.get("currentIndex").and_then(Value::as_u64) {
                    pb_uint(&mut fp, 2, n);
                }
                for n in f.get("deviceIndexes").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_u64) {
                    pb_uint(&mut fp, 3, n);
                }
            }
            // il timestamp di protobufjs arriva come numero o come stringa (Long)
            let ts = v.get("timestamp").and_then(|t| t.as_i64().or_else(|| t.as_str().and_then(|s| s.parse().ok()))).unwrap_or_default();
            store.set_sync_key(&key_id, AppStateSyncKey { key_data: buf(field(&v, "keyData")?)?, fingerprint: fp, timestamp: ts }).await.map_err(|e| e.to_string())?;
            r.app_state_keys += 1;
        } else if let Some(pn) = name.strip_prefix("lid-mapping-").filter(|s| !s.ends_with("_reverse")) {
            // lid-mapping-<numero>.json contiene l'id anonimo; il file _reverse è la stessa coppia girata
            if let Some(lid) = read_json(&path)?.as_str() {
                lids.push(LidPnMappingEntry { lid: lid.into(), phone_number: pn.into(), created_at: now, updated_at: now, learning_source: "other".into() });
            }
        }
    }
    r.lid_mappings = lids.len();
    store.put_lid_mappings(&lids).await.map_err(|e| e.to_string())?;
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_buffers_in_both_formats() {
        assert_eq!(buf(&serde_json::json!({"type": "Buffer", "data": "AQI="})).unwrap(), vec![1, 2]);
        assert_eq!(buf(&serde_json::json!({"type": "Buffer", "data": [1, 2]})).unwrap(), vec![1, 2]);
    }

    #[test]
    fn protobuf_by_hand() {
        let mut out = vec![];
        pb_uint(&mut out, 1, 300);
        pb_bytes(&mut out, 2, &[9]);
        assert_eq!(out, vec![0x08, 0xac, 0x02, 0x12, 0x01, 0x09]);
    }
}
