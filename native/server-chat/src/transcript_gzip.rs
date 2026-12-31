//! The packed form of an old transcript (`scripts/lib/retention/transcript-retention.ts`):
//! `<path>.gz`, read back as text.

use std::io::Read;
use std::path::Path;

/// The text of `<path>.gz`, `None` when there is no such file.
pub fn read_gzipped_transcript(path: &Path) -> std::io::Result<Option<String>> {
    let mut packed = path.as_os_str().to_owned();
    packed.push(".gz");
    let file = match std::fs::File::open(&packed) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    flate2::read::MultiGzDecoder::new(file).read_to_end(&mut bytes)?;
    // As `toString("utf-8")`: a bad byte does not lose the transcript.
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn a_packed_transcript_reads_back_and_a_missing_one_is_none() {
        let dir = std::env::temp_dir().join(format!("topics-gz-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("t.jsonl");
        assert_eq!(read_gzipped_transcript(&path).expect("read"), None);
        let mut out = flate2::write::GzEncoder::new(std::fs::File::create(dir.join("t.jsonl.gz")).expect("create"), flate2::Compression::default());
        out.write_all(b"{\"a\":1}\n").expect("write");
        out.finish().expect("finish");
        assert_eq!(read_gzipped_transcript(&path).expect("read").as_deref(), Some("{\"a\":1}\n"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
