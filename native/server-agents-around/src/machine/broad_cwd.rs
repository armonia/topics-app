//! `server/lib/broad-cwd.ts`: a cwd too broad to stand for a project.

use std::path::{Path, PathBuf};

use topics_server_files::paths;

use super::expand_home::home_dir_in;

/// HOME, with the platform's own answer when the variable is not set or empty.
pub fn home_dir() -> String {
    std::env::var("HOME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| home_dir_in(&super::process_env))
}

pub fn is_broad_cwd(cwd: &str, home: &str) -> bool {
    if cwd.is_empty() || cwd == home {
        return true;
    }
    let abs = paths::resolve(cwd);
    if abs.parent().is_none() {
        return true;
    }
    home.len() > 1 && paths::is_inside(Path::new(home), &abs)
}

fn real_or(path: PathBuf) -> PathBuf {
    std::fs::canonicalize(&path).unwrap_or(path)
}

/// The replacement string of `cwd.replace(/^~/, home)`, `$` patterns included.
fn replace_tilde(cwd: &str, home: &str) -> String {
    let rest = &cwd[1..];
    let mut out = String::new();
    let mut chars = home.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('$', Some('$')) => out.push('$'),
            ('$', Some('&')) => out.push('~'),
            ('$', Some('`')) => {}
            ('$', Some('\'')) => out.push_str(rest),
            _ => {
                out.push(c);
                continue;
            }
        }
        chars.next();
    }
    out + rest
}

/// May a paired device name `cwd` as a project directory? The broad default, or a
/// folder inside a project the server knows (`in_project`).
pub fn is_client_project_path_accepted(cwd: &str, in_project: &dyn Fn(&str) -> Option<String>, home: &str) -> bool {
    let expanded = if cwd.starts_with('~') && !home.is_empty() { replace_tilde(cwd, home) } else { cwd.to_owned() };
    let real = real_or(paths::resolve(&expanded));
    let real_home = if home.is_empty() { String::new() } else { paths::text(&real_or(PathBuf::from(home))) };
    is_broad_cwd(&paths::text(&real), &real_home) || in_project(cwd).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_its_ancestors_and_the_root_are_broad() {
        for cwd in ["", "/", "/h", "/h/me", "//"] {
            assert!(is_broad_cwd(cwd, "/h/me"), "{cwd}");
        }
        for cwd in ["/h/me/proj", "/h/meta", "/tmp"] {
            assert!(!is_broad_cwd(cwd, "/h/me"), "{cwd}");
        }
    }

    #[test]
    fn a_device_cannot_name_a_folder_outside_projects() {
        let known = |p: &str| (p == "/srv/known").then(|| p.to_owned());
        assert!(is_client_project_path_accepted("~", &known, "/h/me"));
        assert!(is_client_project_path_accepted("/srv/known", &known, "/h/me"));
        assert!(!is_client_project_path_accepted("~/.ssh", &known, "/h/me"));
    }
}
