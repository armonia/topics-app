//! A reader of an append-only JSONL file that consumes only what was added since
//! the last call (`server/lib/incremental-jsonl-scan.ts`).

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub trait ScanSpec {
    type State: Clone;
    type Answer;
    fn blank(&self) -> Self::State;
    /// Folds one batch of complete lines into the state.
    fn scan_lines(&self, state: &mut Self::State, lines: &[&str]);
    fn choose(&self, state: &Self::State) -> Option<Self::Answer>;
}

#[derive(Clone)]
struct Scanned<S> {
    offset: u64,
    /// Raw bytes of the unfinished line: a read may end inside a character.
    carry: Vec<u8>,
    state: S,
}

pub struct IncrementalJsonlScanner<P: ScanSpec> {
    spec: P,
    cache_max: usize,
    cache: HashMap<PathBuf, Scanned<P::State>>,
    /// Least recently used first.
    order: VecDeque<PathBuf>,
}

impl<P: ScanSpec> IncrementalJsonlScanner<P> {
    pub fn new(spec: P, cache_max: usize) -> Self {
        Self { spec, cache_max, cache: HashMap::new(), order: VecDeque::new() }
    }

    /// `None` when the file cannot be read.
    pub fn scan(&mut self, path: &Path) -> Option<P::Answer> {
        let mut file = File::open(path).ok()?;
        let size = file.metadata().ok()?.len();
        let mut st = match self.cache.get(path) {
            Some(st) if size >= st.offset => st.clone(),
            _ => Scanned { offset: 0, carry: Vec::new(), state: self.spec.blank() },
        };
        if size > st.offset {
            file.seek(SeekFrom::Start(st.offset)).ok()?;
            let mut combined = std::mem::take(&mut st.carry);
            let read = file.take(size - st.offset).read_to_end(&mut combined).ok()? as u64;
            let consumed = match combined.iter().rposition(|b| *b == b'\n') {
                Some(last) => {
                    let text = String::from_utf8_lossy(&combined[..last]);
                    let lines: Vec<&str> = text.split('\n').collect();
                    self.spec.scan_lines(&mut st.state, &lines);
                    last + 1
                }
                None => 0,
            };
            st.carry = combined.split_off(consumed);
            st.offset += read;
            self.touch(path, st.clone());
        }
        // An unterminated last line is parsed without being consumed.
        if !st.carry.is_empty() {
            let mut peek = st.state.clone();
            let text = String::from_utf8_lossy(&st.carry);
            self.spec.scan_lines(&mut peek, &[&text]);
            return self.spec.choose(&peek);
        }
        self.spec.choose(&st.state)
    }

    fn touch(&mut self, path: &Path, st: Scanned<P::State>) {
        if self.cache.insert(path.to_path_buf(), st).is_some() {
            self.order.retain(|p| p != path);
        }
        self.order.push_back(path.to_path_buf());
        while self.cache.len() > self.cache_max {
            let Some(oldest) = self.order.pop_front() else { break };
            self.cache.remove(&oldest);
        }
    }
}
