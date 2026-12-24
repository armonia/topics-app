//! What the diff panel can show of a changed file, decided by its extension.
//! The byte route of the diff serves only these, with this content type.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewKind {
    Image,
    Svg,
    Markdown,
}

impl PreviewKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Svg => "svg",
            Self::Markdown => "markdown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreviewType {
    pub kind: PreviewKind,
    pub mime: &'static str,
}

/// `None` when the panel only has the text diff.
pub fn preview_type_of(path: &str) -> Option<PreviewType> {
    let name = path.rsplit('/').next().unwrap_or(path);
    // `.png` alone is a hidden file with no extension, not a picture.
    let dot = name.rfind('.').filter(|dot| *dot > 0)?;
    let (kind, mime) = match name[dot + 1..].to_lowercase().as_str() {
        "png" => (PreviewKind::Image, "image/png"),
        "jpg" | "jpeg" => (PreviewKind::Image, "image/jpeg"),
        "gif" => (PreviewKind::Image, "image/gif"),
        "webp" => (PreviewKind::Image, "image/webp"),
        "avif" => (PreviewKind::Image, "image/avif"),
        "bmp" => (PreviewKind::Image, "image/bmp"),
        "ico" => (PreviewKind::Image, "image/x-icon"),
        "svg" => (PreviewKind::Svg, "image/svg+xml"),
        "md" | "markdown" => (PreviewKind::Markdown, "text/markdown; charset=utf-8"),
        _ => return None,
    };
    Some(PreviewType { kind, mime })
}
