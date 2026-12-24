//! `shared/free-models.ts`, what the routing rules read.

pub const FREE_RUNTIME: &str = "jcode";
pub const FREE_AUTO_SELECTION: &str = "free:auto";

pub fn is_free_model_id(model: &str) -> bool {
    model.starts_with("free-")
}
