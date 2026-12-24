//! `server/memory/docs-index.ts`: ranked (BM25) search over the cards of every
//! store, re-reading only the files whose time or size changed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;

use regex::Regex;
use serde_json::{json, Value};

use crate::js;
use crate::stores::{read_text, Store};

const CHUNK_CHARS: usize = 900;
const K1: f64 = 1.5;
const B: f64 = 0.75;

fn tokenize(text: &str) -> Vec<String> {
    static WORD: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(word) = WORD.get_or_init(|| Regex::new(r"[\p{L}\p{N}]{2,}").ok()) else {
        return Vec::new();
    };
    word.find_iter(&text.to_lowercase()).map(|m| m.as_str().to_string()).collect()
}

/// Paragraphs packed up to `CHUNK_CHARS`; a longer one is cut hard.
fn chunk_text(text: &str) -> Vec<String> {
    static BLANK: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(blank) = BLANK.get_or_init(|| Regex::new(r"\n\s*\n").ok()) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut cur = String::new();
    for para in blank.split(text) {
        let p = js::trim(para);
        if p.is_empty() {
            continue;
        }
        let length = js::len(p);
        if !cur.is_empty() && js::len(&cur) + length + 2 > CHUNK_CHARS {
            out.push(std::mem::take(&mut cur));
        }
        if length > CHUNK_CHARS {
            let units: Vec<u16> = p.encode_utf16().collect();
            out.extend(units.chunks(CHUNK_CHARS).map(String::from_utf16_lossy));
        } else {
            if !cur.is_empty() {
                cur.push_str("\n\n");
            }
            cur.push_str(p);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

struct Chunk {
    store: String,
    file: String,
    name: String,
    text: String,
    tokens: Vec<String>,
}

pub struct Stats {
    documents: usize,
    chunks: usize,
    rebuilt: usize,
}

impl Stats {
    pub fn json(&self) -> Value {
        json!({ "documents": self.documents, "chunks": self.chunks, "rebuilt": self.rebuilt })
    }
}

/// Time and size of a file, with what was cut out of it.
type Read = ((Option<SystemTime>, u64), Vec<Chunk>);

/// One document per store and file, in the order it was first read.
#[derive(Default)]
pub struct DocsIndex {
    order: Vec<(String, String)>,
    files: HashMap<(String, String), Read>,
}

impl DocsIndex {
    pub fn reset(&mut self) {
        self.order.clear();
        self.files.clear();
    }

    fn visit(&mut self, seen: &mut HashSet<(String, String)>, rebuilt: &mut usize, store: &str, path: &Path, file: &str, name: &str) {
        let key = (store.to_string(), file.to_string());
        let Ok(stat) = std::fs::metadata(path) else { return };
        let signature = (stat.modified().ok(), stat.len());
        seen.insert(key.clone());
        if self.files.get(&key).is_some_and(|f| f.0 == signature) {
            return;
        }
        if stat.is_dir() {
            return;
        }
        let chunks = chunk_text(&read_text(path))
            .into_iter()
            .map(|text| Chunk {
                tokens: tokenize(&format!("{name} {text}")),
                store: key.0.clone(),
                file: key.1.clone(),
                name: name.to_string(),
                text,
            })
            .collect();
        if self.files.insert(key.clone(), (signature, chunks)).is_none() {
            self.order.push(key);
        }
        *rebuilt += 1;
    }

    /// Corpus: every card, each store's `MEMORY.md`, and the extra folders or files.
    pub fn refresh(&mut self, stores: &[Store], extra: &[PathBuf]) -> Stats {
        let mut seen = HashSet::new();
        let mut rebuilt = 0;
        for store in stores {
            for card in &store.cards {
                self.visit(
                    &mut seen,
                    &mut rebuilt,
                    &store.id,
                    &store.path.join(&card.file),
                    &card.file,
                    &card.name,
                );
            }
            if let Some(index) = &store.index {
                let name = index.path.file_name().unwrap_or_default().to_string_lossy();
                self.visit(&mut seen, &mut rebuilt, &store.id, &index.path, &name, &name);
            }
        }
        for path in extra {
            let Ok(stat) = std::fs::metadata(path) else { continue };
            let files: Vec<PathBuf> = if stat.is_dir() {
                std::fs::read_dir(path)
                    .into_iter()
                    .flatten()
                    .filter_map(|e| Some(e.ok()?.path()))
                    .filter(|p| p.to_string_lossy().ends_with(".md"))
                    .collect()
            } else {
                vec![path.clone()]
            };
            for file in files {
                let full = file.to_string_lossy().into_owned();
                let name = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
                self.visit(&mut seen, &mut rebuilt, "extra", &file, &full, &name);
            }
        }
        self.order.retain(|key| seen.contains(key));
        self.files.retain(|key, _| seen.contains(key));
        Stats {
            documents: self.files.len(),
            chunks: self.chunks().count(),
            rebuilt,
        }
    }

    fn chunks(&self) -> impl Iterator<Item = &Chunk> {
        self.order.iter().filter_map(|key| self.files.get(key)).flat_map(|f| &f.1)
    }

    /// The best chunk of each file represents it.
    pub fn search(&self, query: &str, limit: usize) -> Vec<Value> {
        let mut terms = tokenize(query);
        let mut unique = HashSet::new();
        terms.retain(|t| unique.insert(t.clone()));
        let chunks: Vec<&Chunk> = self.chunks().collect();
        if terms.is_empty() || chunks.is_empty() {
            return Vec::new();
        }
        let total = chunks.len() as f64;
        let average = chunks.iter().map(|c| c.tokens.len()).sum::<usize>() as f64 / total;
        let average = if average == 0.0 { 1.0 } else { average };
        let frequency: HashMap<&str, f64> = terms
            .iter()
            .map(|t| (t.as_str(), chunks.iter().filter(|c| c.tokens.contains(t)).count() as f64))
            .collect();
        let mut best: Vec<(f64, &Chunk)> = Vec::new();
        let mut at: HashMap<(&str, &str), usize> = HashMap::new();
        for chunk in &chunks {
            // In the order the words first appear: it is the order the sum is made in.
            let mut counts: Vec<(&str, f64)> = Vec::new();
            for word in &chunk.tokens {
                if !frequency.contains_key(word.as_str()) {
                    continue;
                }
                match counts.iter_mut().find(|c| c.0 == word) {
                    Some(count) => count.1 += 1.0,
                    None => counts.push((word, 1.0)),
                }
            }
            let mut score = 0.0;
            for (term, count) in counts {
                let n = frequency.get(term).copied().unwrap_or(0.0);
                let rarity = (1.0 + (total - n + 0.5) / (n + 0.5)).ln();
                score += (rarity * count * (K1 + 1.0)) / (count + K1 * (1.0 - B + (B * chunk.tokens.len() as f64) / average));
            }
            if score <= 0.0 {
                continue;
            }
            let rounded = js::round(score * 1000.0) / 1000.0;
            match at.get(&(chunk.store.as_str(), chunk.file.as_str())) {
                // Compared with the rounded score kept, as Bun does.
                Some(&i) if best[i].0 < score => best[i] = (rounded, chunk),
                Some(_) => {}
                None => {
                    at.insert((&chunk.store, &chunk.file), best.len());
                    best.push((rounded, chunk));
                }
            }
        }
        best.sort_by(|a, b| b.0.total_cmp(&a.0));
        best.into_iter()
            .take(limit)
            .map(|(score, c)| json!({ "storeId": c.store, "file": c.file, "name": c.name, "score": js::num(score), "snippet": js::head(&c.text, 240) }))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_and_words() {
        assert_eq!(chunk_text("a\n\nbb\n \n\ncc"), vec!["a\n\nbb\n\ncc"]);
        assert_eq!(chunk_text(&"x".repeat(2000)).len(), 3);
        assert_eq!(tokenize("A Heron, è 42!"), vec!["heron", "42"]);
    }
}
