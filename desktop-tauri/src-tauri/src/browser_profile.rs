//! Which data store a browser pane uses, and what of it may leave.
//!
//! TWO SHARED PROFILES. The tabs the person opens share one store, so signing in
//! once is enough; the pages agents open share another one, and nothing passes
//! from the first to the second. The pane's id says whose it is: the person's
//! tabs are born `new-<uuid>`, an agent's page is named after its chat, terminal
//! or task. An id nobody recognises counts as an agent's, the side that holds
//! none of the person's sign-ins.
//!
//! A STORE OF ITS OWN is what a pane had before the profiles, and it keeps it: the
//! folder on disk is the only record of that. "Keep this tab separate" makes the
//! same folder.
//!
//! WHAT MAY LEAVE. A shared store holds every site of the person. Reading the
//! cookies of a pane answers with those of the open site only.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

const PERSON_STORE: &str = "topics:profile:person";
const AGENTS_STORE: &str = "topics:profile:agents";
/// The stores no pane owns: closing a tab, emptying a cache and the round of the
/// old stores leave them alone.
pub(crate) const SHARED_STORES: [&str; 2] = [PERSON_STORE, AGENTS_STORE];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Profile {
    Person,
    Agents,
    Own,
}

impl Profile {
    pub(crate) fn of(pane_id: &str, has_own_store: bool) -> Self {
        if has_own_store {
            Self::Own
        } else if pane_id.starts_with("new-") {
            Self::Person
        } else {
            Self::Agents
        }
    }

    /// The name the store's identifier is derived from.
    pub(crate) fn store_name(self, pane_id: &str) -> &str {
        match self {
            Self::Person => PERSON_STORE,
            Self::Agents => AGENTS_STORE,
            Self::Own => pane_id,
        }
    }
}

/// The site a host belongs to: `accounts.google.com` is `google.com`. An address
/// or a name without a public suffix is its own site.
pub(crate) fn site_of(host: &str) -> String {
    let host = host.trim_start_matches('.').trim_end_matches('.').to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if bare.parse::<std::net::IpAddr>().is_ok() {
        return bare.to_string();
    }
    psl::domain_str(&host).map(str::to_string).unwrap_or(host)
}

/// The site of the page a pane shows; none for a blank page or a local file.
pub(crate) fn site_of_url(url: &str) -> Option<String> {
    let url = tauri::Url::parse(url).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.host_str().map(site_of))?
}

/// Whether a cookie of `domain` belongs to the open site. No page, no cookies.
pub(crate) fn belongs_to(domain: Option<&str>, open_site: Option<&str>) -> bool {
    matches!((domain, open_site), (Some(domain), Some(site)) if site_of(domain) == site)
}

/// A cookie as WebKit keeps it on disk. No `Debug`: its value never reaches a log.
#[derive(Clone)]
pub(crate) struct StoredCookie {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) domain: String,
    pub(crate) path: String,
    /// Epoch seconds.
    pub(crate) expires: f64,
    pub(crate) created: f64,
    pub(crate) secure: bool,
    pub(crate) http_only: bool,
    pub(crate) same_site: Option<&'static str>,
}

/// Seconds between 1970 and 2001, where Apple's clock starts.
const APPLE_EPOCH: f64 = 978_307_200.0;

/// Reads a `Cookies.binarycookies` file. None when it is not one or is cut short.
/// Reading the file, instead of opening the store, leaves the store as it is.
pub(crate) fn parse_cookie_file(bytes: &[u8]) -> Option<Vec<StoredCookie>> {
    fn le(b: &[u8], at: usize) -> Option<usize> {
        Some(u32::from_le_bytes(b.get(at..at.checked_add(4)?)?.try_into().ok()?) as usize)
    }
    fn be(b: &[u8], at: usize) -> Option<usize> {
        Some(u32::from_be_bytes(b.get(at..at.checked_add(4)?)?.try_into().ok()?) as usize)
    }
    fn date(b: &[u8], at: usize) -> Option<f64> {
        Some(f64::from_le_bytes(b.get(at..at.checked_add(8)?)?.try_into().ok()?) + APPLE_EPOCH)
    }
    fn text(b: &[u8], at: usize) -> Option<String> {
        let tail = b.get(at..)?;
        let end = tail.iter().position(|c| *c == 0)?;
        Some(String::from_utf8_lossy(&tail[..end]).into_owned())
    }
    if bytes.get(..4)? != b"cook" {
        return None;
    }
    let pages = be(bytes, 4)?;
    let mut start = pages.checked_mul(4)?.checked_add(8)?;
    let mut out = Vec::new();
    for page_no in 0..pages {
        let size = be(bytes, 8 + 4 * page_no)?;
        let page = bytes.get(start..start.checked_add(size)?)?;
        start += size;
        for i in 0..le(page, 4)? {
            let record = page.get(le(page, i.checked_mul(4)?.checked_add(8)?)?..)?;
            let flags = le(record, 8)?;
            out.push(StoredCookie {
                domain: text(record, le(record, 16)?)?,
                name: text(record, le(record, 20)?)?,
                path: text(record, le(record, 24)?)?,
                value: text(record, le(record, 28)?)?,
                expires: date(record, 40)?,
                created: date(record, 48)?,
                secure: flags & 1 != 0,
                http_only: flags & 4 != 0,
                same_site: match flags & 0x18 {
                    0x08 => Some("Lax"),
                    0x18 => Some("Strict"),
                    _ => None,
                },
            });
        }
    }
    Some(out)
}

/// What the person's profile takes for one site.
pub(crate) struct SiteImport {
    pub(crate) site: String,
    /// How many stores had a sign-in for it.
    pub(crate) stores: usize,
    pub(crate) cookies: Vec<StoredCookie>,
}

/// Picks, site by site, the cookies the person's profile starts with. A site is
/// worth taking where it has an HttpOnly cookie still alive, which is what a
/// sign-in looks like; in more than one store the one used last wins, and a site
/// is never put together from two. `already` are the sites the profile has.
pub(crate) fn plan_import(stores: Vec<Vec<StoredCookie>>, already: &HashSet<String>, now: f64) -> Vec<SiteImport> {
    let mut found: BTreeMap<String, (usize, f64, Vec<StoredCookie>)> = BTreeMap::new();
    for store in stores {
        let mut sites: BTreeMap<String, Vec<StoredCookie>> = BTreeMap::new();
        for cookie in store.into_iter().filter(|c| c.expires > now) {
            sites.entry(site_of(&cookie.domain)).or_default().push(cookie);
        }
        for (site, cookies) in sites {
            if already.contains(&site) || !cookies.iter().any(|c| c.http_only) {
                continue;
            }
            let used = cookies.iter().map(|c| c.created).fold(f64::MIN, f64::max);
            match found.get_mut(&site) {
                Some((stores, last, best)) => {
                    *stores += 1;
                    if used > *last {
                        (*last, *best) = (used, cookies);
                    }
                }
                None => {
                    found.insert(site, (1, used, cookies));
                }
            }
        }
    }
    found.into_iter().map(|(site, (stores, _, cookies))| SiteImport { site, stores, cookies }).collect()
}

/// The cookies of every store under `root` but the shared ones, given by the names
/// of their folders. Reads only; a file that cannot be read is skipped.
pub(crate) fn read_stores(root: &Path, shared: &[String]) -> Vec<Vec<StoredCookie>> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| !shared.iter().any(|s| e.file_name().eq_ignore_ascii_case(s)))
        .filter_map(|e| std::fs::read(e.path().join("Cookies/Cookies.binarycookies")).ok())
        .filter_map(|bytes| parse_cookie_file(&bytes))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(domain: &str, name: &str, created: f64, http_only: bool) -> StoredCookie {
        StoredCookie {
            name: name.into(), value: format!("{name}-value"), domain: domain.into(), path: "/".into(),
            expires: 1_000.0, created, secure: true, http_only, same_site: Some("Lax"),
        }
    }

    /// The bytes WebKit writes, one page (checked against a file of macOS 26).
    fn file(cookies: &[StoredCookie]) -> Vec<u8> {
        let mut records = Vec::new();
        for c in cookies {
            let mut strings = Vec::new();
            let mut at = [0u32; 4];
            for (i, s) in [&c.domain, &c.name, &c.path, &c.value].into_iter().enumerate() {
                at[i] = 56 + strings.len() as u32;
                strings.extend_from_slice(s.as_bytes());
                strings.push(0);
            }
            let flags = u32::from(c.secure) | u32::from(c.http_only) << 2
                | match c.same_site { Some("Lax") => 0x08, Some(_) => 0x18, None => 0 };
            let mut r = Vec::new();
            for v in [56 + strings.len() as u32, 1, flags, 0, at[0], at[1], at[2], at[3], 0, 0] {
                r.extend_from_slice(&v.to_le_bytes());
            }
            r.extend_from_slice(&(c.expires - APPLE_EPOCH).to_le_bytes());
            r.extend_from_slice(&(c.created - APPLE_EPOCH).to_le_bytes());
            r.extend_from_slice(&strings);
            records.push(r);
        }
        let mut page = vec![0, 0, 1, 0];
        page.extend_from_slice(&(records.len() as u32).to_le_bytes());
        let mut at = 12 + 4 * records.len() as u32;
        for r in &records {
            page.extend_from_slice(&at.to_le_bytes());
            at += r.len() as u32;
        }
        page.extend_from_slice(&[0; 4]);
        page.extend(records.concat());
        let mut out = b"cook".to_vec();
        out.extend_from_slice(&1u32.to_be_bytes());
        out.extend_from_slice(&(page.len() as u32).to_be_bytes());
        out.extend(page);
        out
    }

    #[test]
    fn the_id_says_whose_the_pane_is() {
        assert_eq!(Profile::of("new-1", false), Profile::Person);
        for id in ["9f0c-topic", "term-4", "task-7", "", "/Users/x/project"] {
            assert_eq!(Profile::of(id, false), Profile::Agents, "{id}");
        }
        assert_eq!(Profile::of("new-1", true), Profile::Own);
        assert_eq!(Profile::Own.store_name("new-1"), "new-1");
        assert_ne!(Profile::Person.store_name("new-1"), Profile::Agents.store_name("new-1"));
    }

    #[test]
    fn only_the_open_site_leaves() {
        let open = site_of_url("https://mail.google.com/mail/u/0/");
        let open = open.as_deref();
        assert!(belongs_to(Some(".google.com"), open));
        assert!(belongs_to(Some("accounts.google.com"), open));
        for other in [".github.com", "notgoogle.com", "google.com.evil.test", ".co.uk"] {
            assert!(!belongs_to(Some(other), open), "{other}");
        }
        assert!(!belongs_to(None, open));
        for blank in ["about:blank", "file:///tmp/a.html", ""] {
            assert!(!belongs_to(Some(".google.com"), site_of_url(blank).as_deref()), "{blank}");
        }
    }

    #[test]
    fn a_site_is_a_registrable_domain() {
        assert_eq!(site_of(".shop.example.co.uk"), "example.co.uk");
        assert_eq!(site_of("one.github.io"), "one.github.io");
        assert_eq!(site_of("127.0.0.1"), "127.0.0.1");
        assert_eq!(site_of("localhost"), "localhost");
        assert_eq!(site_of_url("http://[::1]:3000/").as_deref(), Some("::1"));
    }

    #[test]
    fn a_cookie_file_reads_back() {
        let read = parse_cookie_file(&file(&[cookie(".a.test", "sid", 10.0, true), cookie("b.test", "x", 20.0, false)])).unwrap();
        assert_eq!(read.len(), 2);
        assert_eq!((read[0].domain.as_str(), read[0].name.as_str(), read[0].value.as_str()), (".a.test", "sid", "sid-value"));
        assert_eq!((read[0].created, read[0].expires, read[0].same_site), (10.0, 1_000.0, Some("Lax")));
        assert!(read[0].secure && read[0].http_only && !read[1].http_only);
    }

    #[test]
    fn a_broken_file_is_refused_not_a_crash() {
        let whole = file(&[cookie(".a.test", "sid", 10.0, true)]);
        for cut in 0..whole.len() {
            assert!(parse_cookie_file(&whole[..cut]).is_none(), "{cut}");
        }
        let mut huge = whole.clone();
        huge[4..8].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(parse_cookie_file(&huge).is_none());
    }

    #[test]
    fn the_store_used_last_wins_whole() {
        let old = vec![cookie(".a.test", "sid", 10.0, true), cookie("www.a.test", "extra", 11.0, true)];
        let new = vec![cookie(".a.test", "sid", 20.0, true)];
        let plan = plan_import(vec![old, new], &HashSet::new(), 100.0);
        assert_eq!(plan.len(), 1);
        assert_eq!((plan[0].site.as_str(), plan[0].stores, plan[0].cookies.len()), ("a.test", 2, 1));
        assert_eq!(plan[0].cookies[0].created, 20.0);
    }

    #[test]
    fn no_sign_in_nothing_expired_nothing_already_there() {
        let mut expired = cookie(".old.test", "sid", 5.0, true);
        expired.expires = 50.0;
        let store = vec![expired, cookie(".seen.test", "ad", 10.0, false), cookie(".mine.test", "sid", 10.0, true)];
        assert!(plan_import(vec![store], &HashSet::from(["mine.test".to_string()]), 100.0).is_empty());
    }

    #[test]
    fn stores_are_read_and_left_as_they_are() {
        let root = std::env::temp_dir().join(format!("topics-profile-{}", std::process::id()));
        for (name, domain) in [("own", ".a.test"), ("SHARED", ".b.test")] {
            std::fs::create_dir_all(root.join(name).join("Cookies")).unwrap();
            std::fs::write(root.join(name).join("Cookies/Cookies.binarycookies"), file(&[cookie(domain, "sid", 1.0, true)])).unwrap();
        }
        std::fs::create_dir_all(root.join("empty")).unwrap();
        let path = root.join("own/Cookies/Cookies.binarycookies");
        let before = (std::fs::read(&path).unwrap(), std::fs::metadata(&path).unwrap().modified().unwrap());
        let read = read_stores(&root, &["shared".to_string()]);
        assert_eq!(read.iter().flatten().map(|c| c.domain.as_str()).collect::<Vec<_>>(), [".a.test"]);
        assert_eq!(before, (std::fs::read(&path).unwrap(), std::fs::metadata(&path).unwrap().modified().unwrap()));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
