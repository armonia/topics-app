//! `shared/relay-ws.ts`: a WebSocket inside the relay pipe. The path and the
//! headers follow the rules of [`crate::shared::relay_http`], one list only.

use serde_json::{json, Map, Value};

use crate::shared::relay_http::{
    decode_utf8, integer, intestazioni_richiesta, is_token, read_headers, read_object, utf16_len, Intestazioni,
};

pub const GENERE_WS: &str = "ws";
pub const GENERE_WS_APERTO: &str = "wsok";
pub const GENERE_WS_CHIUSO: &str = "wsc";
pub const WS_APERTO: u16 = 101;
pub const WS_CHIUSURA_NORMALE: u16 = 1000;
pub const WS_CHIUSURA_ANOMALA: u16 = 1006;

const MAX_PROTOCOLS: usize = 16;
const MAX_PROTOCOL: usize = 128;
const MAX_REASON: usize = 512;

#[derive(Debug, Clone, PartialEq)]
pub struct TestaWs {
    pub p: String,
    pub h: Option<Intestazioni>,
    pub sp: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestaWsAperto {
    pub re: f64,
    pub s: u16,
    pub sp: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestaWsChiuso {
    pub w: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChiusuraWs {
    pub c: u16,
    pub r: String,
}

fn protocol(value: &Value) -> Option<String> {
    let p = value.as_str()?;
    (utf16_len(p) <= MAX_PROTOCOL && is_token(p)).then(|| p.to_string())
}

/// `leggiTestaWs`.
pub fn leggi_testa_ws(raw: &str) -> Option<TestaWs> {
    let head = read_object(raw)?;
    let p = head.get("p")?.as_str()?.to_string();
    let h = read_headers(&head)?;
    let sp = match head.get("sp") {
        None => None,
        Some(list) => {
            let list = list.as_array().filter(|a| a.len() <= MAX_PROTOCOLS)?;
            Some(list.iter().map(protocol).collect::<Option<Vec<_>>>()?)
        }
    };
    Some(TestaWs { p, h, sp })
}

fn stream(head: &Map<String, Value>, key: &str) -> Option<f64> {
    integer(head.get(key)).filter(|n| *n >= 0.0)
}

/// `leggiTestaWsAperto`.
pub fn leggi_testa_ws_aperto(raw: &str) -> Option<TestaWsAperto> {
    let head = read_object(raw)?;
    let re = stream(&head, "re")?;
    let s = integer(head.get("s")).filter(|n| (100.0..=599.0).contains(n))? as u16;
    let sp = match head.get("sp") {
        None => None,
        Some(value) => Some(protocol(value)?),
    };
    Some(TestaWsAperto { re, s, sp })
}

/// `leggiTestaWsChiuso`.
pub fn leggi_testa_ws_chiuso(raw: &str) -> Option<TestaWsChiuso> {
    Some(TestaWsChiuso { w: stream(&read_object(raw)?, "w")? })
}

/// `leggiChiusuraWs` of a text body.
pub fn leggi_chiusura_ws(text: &str) -> Option<ChiusuraWs> {
    let head = read_object(text)?;
    let c = integer(head.get("c")).filter(|n| (1000.0..=4999.0).contains(n))? as u16;
    let r = head.get("r")?.as_str().filter(|r| utf16_len(r) <= MAX_REASON)?.to_string();
    Some(ChiusuraWs { c, r })
}

/// `leggiChiusuraWs` of a byte body.
pub fn leggi_chiusura_ws_bytes(body: &[u8]) -> Option<ChiusuraWs> {
    leggi_chiusura_ws(&decode_utf8(body))
}

impl TestaWs {
    pub fn to_value(&self) -> Value {
        let mut out = Map::new();
        out.insert("p".into(), json!(self.p));
        if let Some(h) = &self.h {
            out.insert("h".into(), json!(h));
        }
        if let Some(sp) = &self.sp {
            out.insert("sp".into(), json!(sp));
        }
        Value::Object(out)
    }
}

impl TestaWsAperto {
    pub fn to_value(&self) -> Value {
        let mut out = json!({ "re": self.re, "s": self.s });
        if let Some(sp) = &self.sp {
            out["sp"] = json!(sp);
        }
        out
    }
}

/// `scriviTestaWs`.
pub fn scrivi_testa_ws(head: &Value) -> String {
    topics_server_core::js::stringify(head)
}

/// `scriviChiusuraWs`.
pub fn scrivi_chiusura_ws(close: &ChiusuraWs) -> String {
    topics_server_core::js::stringify(&json!({ "c": close.c, "r": close.r }))
}

/// `intestazioniUpgrade`: the handshake headers belong to the next connection.
pub fn intestazioni_upgrade(headers: &[(String, String)]) -> Intestazioni {
    intestazioni_richiesta(headers).into_iter().filter(|(n, _)| !n.starts_with("sec-websocket-")).collect()
}

/// `codiceInviabile`: may this code be passed to a real `close()`.
pub fn codice_inviabile(code: f64) -> bool {
    code == f64::from(WS_CHIUSURA_NORMALE) || (3000.0..=4999.0).contains(&code)
}
