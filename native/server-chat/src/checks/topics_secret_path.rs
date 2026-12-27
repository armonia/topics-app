//! `server/lib/topics-secret-path.ts`: reserved credentials are never project files.

pub fn is_topics_secret_path(file_path: &str) -> bool {
    file_path.split(['\\', '/']).any(|part| part.to_lowercase() == ".topics-secrets")
}
