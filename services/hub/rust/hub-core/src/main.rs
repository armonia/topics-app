//! hub-core: il nucleo dell'hub in Rust (traccia R di docs/hub-in-topics.md).
//! Due modi:
//!  - banco: `hub-core serve --port N --fixtures DIR [--state DIR]`; ogni richiesta sceglie il suo caso con l'header
//!    `x-hub-case` (DIR/cases/<caso>/input.json: orologio, quote della tray, override, coda, budget, registro di «Ti aspetta»).
//!    `x-hub-reset: 1` riparte dallo stato del caso, senza l'header lo stato resta (per le sequenze scrivi-poi-leggi).
//!  - vivo: `hub-core serve --live --port N [--upstream URL]`: orologio e file veri; ciò che si calcola altrove
//!    (overview della tray, progetti vivi, sessioni pesanti, decisore dei compiti) lo chiede a `--upstream`, e se non risponde
//!    cade sulle regole o su una risposta vuota, mai su un errore che fermi chi chiama.
use hub_core::api::Api;

use axum::{Router, body::Bytes, extract::State, http::{HeaderMap, Method, Uri}, response::Response};
use std::path::PathBuf;
use std::sync::Arc;

async fn handle(State(api): State<Arc<Api>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    api.handle(method, &uri, &headers, body).await
}

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some("serve") {
        eprintln!("uso: hub-core serve --port N (--fixtures DIR [--state DIR] | --live [--upstream URL])");
        std::process::exit(2);
    }
    let port: u16 = arg(&args, "--port").and_then(|p| p.parse().ok()).unwrap_or(0);
    let live = args.iter().any(|a| a == "--live");
    // le porte dell'hub e di switchboard vivi non si prendono mai da qui finché i chiamanti non sono passati (traccia C1)
    if port == 0 || port == 3360 || port == 3335 || (live && port == 3336) {
        eprintln!("--port obbligatoria, diversa da 3360, 3335 e (dal vivo) 3336");
        std::process::exit(2);
    }
    let fixtures = arg(&args, "--fixtures").map(PathBuf::from);
    if fixtures.is_none() && !live {
        eprintln!("--fixtures obbligatorio, oppure --live");
        std::process::exit(2);
    }
    let state = arg(&args, "--state").map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join(format!("hub-core-{}", std::process::id())));
    let api = Arc::new(match fixtures {
        Some(f) => Api::bench(f, state, port),
        None => Api::live(arg(&args, "--upstream"), vec![port]),
    });
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("runtime");
    rt.block_on(async move {
        let app = Router::new().fallback(handle).with_state(api);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap_or_else(|e| {
            eprintln!("porta {port}: {e}");
            std::process::exit(1);
        });
        eprintln!("hub-core su 127.0.0.1:{port}");
        axum::serve(listener, app).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await.ok();
    });
}
