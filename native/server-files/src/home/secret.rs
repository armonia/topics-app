//! May this hold a key or a password? By its name and place
//! (`shared/secret-names.ts`, `HOME_STATE`) and by what it says
//! (`server/lib/secret-content.ts`). It decides whether to ASK, never whether to
//! refuse: a miss shows a secret on the screen, a false alarm costs a click.

use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use unicode_normalization::UnicodeNormalization;

/// What is looked at: all a page can show as text, and the head of anything bigger.
pub const SECRET_SCAN_MAX: usize = 2 * 1024 * 1024;

macro_rules! re {
    ($name:ident = $pattern:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).expect("a fixed pattern"));
    };
}

// `\b`, `\w` and `\d` are ASCII, as in a JavaScript pattern without the `u` flag.
re!(KNOWN_TOKEN = r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20}|npm_[A-Za-z0-9]{36})(?-u:\b)");
// Shapes the masking of commands does not list, and a file on a disk often holds.
re!(MORE_TOKENS = r"(?-u:\b)(?:sk-proj-(?-u:[\w-]){20,}|[sr]k_live_[A-Za-z0-9]{16,}|ya29\.(?-u:[\w-]){20,}|hf_[A-Za-z0-9]{30,}|ASIA[0-9A-Z]{16}|AGE-SECRET-KEY-1[0-9A-Z]{20,}|eyJ(?-u:[\w-]){10,}\.eyJ(?-u:[\w-]){10,}\.(?-u:[\w-]){10,})|(?-u:\b)PuTTY-User-Key-File-");
// The header and what follows it: a page that quotes the header alone holds no key.
re!(PRIVATE_KEY = r"-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|\s){1,8}[A-Za-z0-9+/=:,.\-\\ \r\n]{24}");
re!(ADDRESS_WITH_PASSWORD = r#"://[^\s:@/'"]{1,64}:([^\s@/'"]{3,128})@"#);
// The end of a secret's name given a value: shell, ini, JSON, YAML, code. The
// value is cut at 512 characters by the caller.
re!(GIVEN = r#"(?i)(?:key|token|secret|password|passwd|passphrase|pass|pwd)["']?[ \t]{0,4}[:=][ \t]{0,4}["'`]?([^\s"'`,;]{6,})"#);
re!(NAME_BEFORE = r"(?-u:[\w.-])*$");
re!(LETTERS = r"(?i)^[a-z]+");
re!(SHOUTED = r"^[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD)$|^(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE)$");
re!(NOT_SECRET_KEY = r"(?:^|_)(?:PUBLIC|PRIMARY|FOREIGN|SORT|PARTITION|CACHE|STORAGE)_KEY$");
re!(SPOKEN = r"(?i)(?:(?:api|access|secret|private|encryption|auth|signing)[_.-]?key|token|secret|password|passwd|passphrase|pwd|(?:^|[_.-])pass)$");
// Written where a value should go: an example, a reference to the environment, a type.
re!(STAND_IN = r"(?i)^[<$%{\[(]|process\.env|import\.meta|environ|getenv|your|example|placeholder|change[-_]?(?:me|it)|x{3,}|\*{3}|\.{3}|…|dummy|redacted|oscurato|^(?:null|none|undefined|true|false|string|required|optional|password|passwd|secret|token|admin|root|postgres|test)$|\(");
// `form.password`, `config.auth.token`: where the value is read from.
re!(REFERENCE = r"(?i)^[a-z_$](?-u:[\w$])*(?:\??\.[a-z_$](?-u:[\w$])*)+$");
re!(ONLY_NUMBER = r"^[0-9.]+$");
re!(LONG_WORD = r"^(?-u:[\w+/=.-]){32,512}$");

fn mixed(value: &str) -> bool {
    value.bytes().any(|b| b.is_ascii_digit()) && value.bytes().any(|b| b.is_ascii_alphabetic())
}

fn gives_a_secret(name: &str, value: &str, code: bool) -> bool {
    if STAND_IN.is_match(value) || REFERENCE.is_match(value) || ONLY_NUMBER.is_match(value) {
        return false;
    }
    let long = value.chars().count();
    // Code names its own keys all day: there only a value made at random counts.
    if code {
        return (SHOUTED.is_match(name) || SPOKEN.is_match(name)) && long >= 16 && mixed(value) && !value.contains([':', '/']);
    }
    if SHOUTED.is_match(name) {
        return !NOT_SECRET_KEY.is_match(name);
    }
    SPOKEN.is_match(name) && long >= 8 && mixed(value)
}

/// `code`: the text is a program, by its name.
pub fn text_holds_secret(text: &str, code: bool) -> bool {
    if KNOWN_TOKEN.is_match(text) || MORE_TOKENS.is_match(text) || PRIVATE_KEY.is_match(text) {
        return true;
    }
    // A file that is one long random word and nothing else is a token somebody saved.
    let alone = if text.len() < 1_024 { text.trim() } else { "" };
    if LONG_WORD.is_match(alone) && mixed(alone) {
        return true;
    }
    if ADDRESS_WITH_PASSWORD.captures_iter(text).any(|c| !STAND_IN.is_match(&c[1])) {
        return true;
    }
    GIVEN.captures_iter(text).any(|found| {
        let whole = found.get(0).expect("the match");
        // The name is read backwards from the word that matters, 80 characters at most.
        let mut from = whole.start().saturating_sub(80);
        while !text.is_char_boundary(from) {
            from += 1;
        }
        let before = NAME_BEFORE.find(&text[from..whole.start()]).map_or("", |m| m.as_str());
        let word = LETTERS.find(whole.as_str()).map_or("", |m| m.as_str());
        let value = &found[1];
        let cut = value.char_indices().nth(512).map_or(value.len(), |(at, _)| at);
        gives_a_secret(&format!("{before}{word}"), &value[..cut], code)
    })
}

/// The same of a file's bytes. What is not text is not judged here.
pub fn bytes_hold_secret(bytes: &[u8], code: bool) -> bool {
    let head = &bytes[..bytes.len().min(SECRET_SCAN_MAX)];
    // Windows writes its notes in UTF-16, where every other byte is a zero.
    let wide = match head {
        [0xff, 0xfe, rest @ ..] => Some((rest, u16::from_le_bytes as fn([u8; 2]) -> u16)),
        [0xfe, 0xff, rest @ ..] => Some((rest, u16::from_be_bytes as fn([u8; 2]) -> u16)),
        _ => None,
    };
    match wide {
        Some((rest, unit)) => {
            let units = rest.chunks_exact(2).map(|pair| unit([pair[0], pair[1]]));
            let text: String = char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect();
            text_holds_secret(&text, code)
        }
        None if head[..head.len().min(8_192)].contains(&0) => false,
        None => {
            let text = String::from_utf8_lossy(head);
            text_holds_secret(text.strip_prefix('\u{feff}').unwrap_or(&text), code)
        }
    }
}

// ---- by name and place ----

re!(SECRET_NAME = r"(?i)\.env|\.key|\.tfvars|kubeconfig|key.*\.json$|service[-_.]?account.*\.json$|token|secret|credential|passw|keychain|^\.(ssh|aws|gnupg|netrc|npmrc|pypirc|pgpass|docker|kube|dev\.vars|git|claude\.json)$|^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|p8|p12|pfx|jks|asc|keystore|ovpn)|^auth\.json|^hosts\.yml$|^rclone\.conf$|_history$");
re!(SECRET_FOLDER = r"(?i)^(\.(ssh|gnupg|aws|azure|kube|docker|password-store|topics-secrets|1password)|keychains|keyrings)$");
re!(SECRET_SHAPE = r"(?i)^(\.git-credentials|\.credentials\.json|_netrc|daemon-state\.json|logins\.json|key4\.db|cookies|login data|id_[^.]+)$|\.(kdbx|mobileconfig|gpg)$");
re!(PUBLIC_SHAPE = r"(?i)^\.env\.(example|sample|template)$|\.pub$");
re!(SOURCE_SHAPE = r"(?i)\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|swift|java|kt|c|h|cpp|css|scss|html|md|mdx|vue|svelte|sql|png|jpe?g|svg)$");
// Words that hold «key» or «token» and are about something else.
re!(HARMLESS_WORD = r"(?i)key(?:board|bind|map|note|word|frame|stroke)|(?:mon|tur|hoc|don|whis)key|tokeni[sz]|secretar");
re!(HOME_STATE = r"^/(\.topics-server-env|\.topics/[^/]*\.json|\.(zshenv|zshrc|zprofile|zlogin|profile|bashrc|bash_profile)$|\.ssh|\.config/stripe/|\.claude/\.credentials)");
re!(TOPICS_STATE = r"(?i)[\\/]\.topics[\\/]daemon-state\.json$");
// Programs, for the reading of what a file says.
re!(CODE_SHAPE = r"(?i)\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|swift|java|kt|c|h|cpp|css|scss|html|vue|svelte|sql)$");

pub(super) fn is_code(path: &Path) -> bool {
    CODE_SHAPE.is_match(&path.to_string_lossy())
}

pub(super) fn base_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn is_secret_name(name: &str) -> bool {
    !PUBLIC_SHAPE.is_match(name)
        && (SECRET_SHAPE.is_match(name) || (!SOURCE_SHAPE.is_match(name) && HARMLESS_WORD.replace_all(name, "").split(['\\', '/']).any(|p| SECRET_NAME.is_match(p))))
}

/// `path` from the home folder, `/` between its parts.
fn below_home(home: &Path, path: &Path) -> String {
    let path = crate::paths::below(path, home).unwrap_or_else(|| path.to_path_buf());
    path.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/")
}

/// `path` is one of the folders of keys, or is inside one.
pub(super) fn is_in_secret_folder(home: &Path, path: &Path) -> bool {
    below_home(home, path).split('/').any(|part| SECRET_FOLDER.is_match(part))
}

/// By the name and the place alone: what the file says is not read.
pub fn is_secret_file(home: &Path, path: &Path) -> bool {
    is_in_secret_folder(home, path) || is_secret_name(&base_name(path)) || HOME_STATE.is_match(&format!("/{}", below_home(home, path)))
}

/// The folder Topics keeps for itself, however APFS would spell it.
pub(super) fn is_topics_secret_path(path: &Path) -> bool {
    path.to_string_lossy().split(['\\', '/']).any(|part| part.nfkc().collect::<String>().to_uppercase().to_lowercase() == ".topics-secrets")
}

/// What Topics itself signs in with, wherever a copy of its folder may be.
pub(super) fn is_topics_credential(path: &Path) -> bool {
    is_topics_secret_path(path) || base_name(path).to_lowercase() == ".topics-server-env" || TOPICS_STATE.is_match(&path.to_string_lossy())
}
