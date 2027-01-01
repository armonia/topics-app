//! `server/browser-local-file-url.ts` and the agent's navigation guard of
//! `browser-tools-handler.ts`: an agent never gets `file://`, a local file it
//! may see is served over http by `/api/media`.

use url::Url;

use crate::engine::LocalFiles;

const MEDIA_REF_PREFIX: &str = "/api/media?path=";
const DESKTOP_PROXY_PORT: u16 = 13333;

/// `decodeURIComponent`; `None` where JS would throw.
pub(crate) fn decode_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `encodeURIComponent`.
fn encode_component(text: &str) -> String {
    text.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn local_path_of(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.starts_with('/') {
        return decode_component(s);
    }
    if !s.get(..5).is_some_and(|head| head.eq_ignore_ascii_case("file:")) {
        return None;
    }
    let url = Url::parse(s).ok()?;
    if url.host_str().is_some_and(|h| !h.is_empty() && h != "localhost") {
        return None;
    }
    decode_component(url.path()).filter(|p| p.starts_with('/'))
}

/// An absolute `/api/media` URL of this server, as the relative reference.
fn media_ref_of_own_origin(raw: &str, files: Option<&dyn LocalFiles>) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.path() != "/api/media" {
        return None;
    }
    let own = files.and_then(|f| Url::parse(&f.origin()).ok());
    let host = url.host_str()?;
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    if !loopback && own.as_ref().and_then(|o| o.host_str()) != Some(host) {
        return None;
    }
    if url.port() != own.as_ref().and_then(|o| o.port()) && url.port() != Some(DESKTOP_PROXY_PORT) {
        return None;
    }
    let path = url.query_pairs().find(|(k, _)| k == "path").map(|(_, v)| v.into_owned()).filter(|p| !p.is_empty())?;
    Some(format!("{MEDIA_REF_PREFIX}{}", encode_component(&path)))
}

/// A path or a `file:` URL as the `/api/media` reference that serves it; `None`
/// for anything else. The refusal says why, without naming who asked.
fn serve_local_path<'a>(url: &str, files: Option<&'a dyn LocalFiles>) -> Result<Option<(String, &'a dyn LocalFiles)>, String> {
    let Some(path) = local_path_of(url) else { return Ok(None) };
    let Some(files) = files else { return Err("local files can't be served: this server has no media allowlist wired".into()) };
    let allowed = if files.is_path_allowed(&path) { Some(path.clone()) } else { files.resolve_project_path(&path)? };
    let Some(allowed) = allowed else {
        return Err(format!(
            "\"{path}\" is outside the paths this server may serve. Local files are shown over http (/api/media), never as file://. Copy it into your evidence folder under ~/.topics/media (an allowed media folder) and open it from there, or open the project it belongs to."
        ));
    };
    if !files.exists(&allowed) {
        return Err(format!("\"{allowed}\" does not exist"));
    }
    Ok(Some((format!("{MEDIA_REF_PREFIX}{}", encode_component(&allowed)), files)))
}

/// `toServableUrl` for the engine's own navigations: the URL to load instead of
/// a local file, `None` to go on with `url` as it is. A reference already served
/// comes from a phone, which leaves the origin to whoever loads the page.
pub fn servable_url(url: &str, files: &dyn LocalFiles) -> Result<Option<String>, String> {
    if url.starts_with(MEDIA_REF_PREFIX) {
        return Ok(Some(format!("{}{url}", files.origin().trim_end_matches('/'))));
    }
    Ok(serve_local_path(url, Some(files))?.map(|(reference, files)| format!("{}{reference}", files.origin().trim_end_matches('/'))))
}

/// Where the pane really goes for the URL an agent asked for. `relative` is for
/// a pane with an origin of its own.
pub fn resolve_agent_nav_url(url: &str, tool: &str, relative: bool, files: Option<&dyn LocalFiles>, allow_all_schemes: bool) -> Result<String, String> {
    let url = media_ref_of_own_origin(url, files).unwrap_or_else(|| url.to_string());
    let absolute = |reference: &str, files: &dyn LocalFiles| format!("{}{reference}", files.origin().trim_end_matches('/'));
    if url.starts_with(MEDIA_REF_PREFIX) {
        return Ok(match files {
            Some(files) if !relative => absolute(&url, files),
            _ => url,
        });
    }
    if let Some(served) = serve_local_path(&url, files).map_err(|reason| format!("{tool}: {reason}"))? {
        let (reference, files) = served;
        return Ok(if relative { reference } else { absolute(&reference, files) });
    }
    if !allow_all_schemes {
        let Ok(parsed) = Url::parse(&url) else { return Err(format!("browser_open: invalid URL \"{url}\"")) };
        let scheme = format!("{}:", parsed.scheme());
        if !matches!(scheme.as_str(), "http:" | "https:" | "about:" | "data:") {
            return Err(format!(
                "browser_open: scheme \"{scheme}\" is not allowed for agent navigation (allowed: http, https, about, data). Set BROWSER_ALLOW_ALL_SCHEMES=1 to override."
            ));
        }
    }
    Ok(url)
}
