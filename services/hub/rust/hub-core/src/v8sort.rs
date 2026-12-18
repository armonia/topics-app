//! Array#sort di V8 (TimSort di third_party/v8/builtins/array-sort.tq), passo per passo.
// Con un comparatore incoerente (byUrgency con `due` non numerico dà NaN) il risultato dipende dall'algoritmo:
// un insertion sort qualsiasi dà un altro ordine. Qui si rifanno le stesse comparazioni nello stesso ordine.

const MIN_GALLOP_WINS: usize = 7;
const SHORT: usize = 8;

struct State<'a, T, F: Fn(&T, &T) -> f64> {
    a: &'a mut [T],
    cmp: F,
    min_gallop: usize,
    runs: Vec<(usize, usize)>, // (base, lunghezza)
}

fn min_run_length(mut n: usize) -> usize {
    let mut r = 0;
    while n >= 64 {
        r |= n & 1;
        n >>= 1;
    }
    n + r
}

// Gallop su una fetta qualunque (l'array o la copia temporanea): `key` è un valore, non un indice.
fn gallop_left<T, F: Fn(&T, &T) -> f64>(cmp: &F, arr: &[T], key: &T, base: usize, length: usize, hint: usize) -> usize {
    let (mut last_ofs, mut offset): (isize, isize) = (0, 1);
    let (hint_i, len_i) = (hint as isize, length as isize);
    let at = |i: isize| &arr[(base as isize + i) as usize];
    if cmp(at(hint_i), key) < 0.0 {
        let max_ofs = len_i - hint_i;
        while offset < max_ofs {
            if cmp(at(hint_i + offset), key) >= 0.0 { break; }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs { offset = max_ofs; }
        last_ofs += hint_i;
        offset += hint_i;
    } else {
        let max_ofs = hint_i + 1;
        while offset < max_ofs {
            if cmp(at(hint_i - offset), key) < 0.0 { break; }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs { offset = max_ofs; }
        let tmp = last_ofs;
        last_ofs = hint_i - offset;
        offset = hint_i - tmp;
    }
    last_ofs += 1;
    while last_ofs < offset {
        let m = last_ofs + ((offset - last_ofs) >> 1);
        if cmp(at(m), key) < 0.0 { last_ofs = m + 1; } else { offset = m; }
    }
    offset as usize
}

fn gallop_right<T, F: Fn(&T, &T) -> f64>(cmp: &F, arr: &[T], key: &T, base: usize, length: usize, hint: usize) -> usize {
    let (mut last_ofs, mut offset): (isize, isize) = (0, 1);
    let (hint_i, len_i) = (hint as isize, length as isize);
    let at = |i: isize| &arr[(base as isize + i) as usize];
    if cmp(key, at(hint_i)) < 0.0 {
        let max_ofs = hint_i + 1;
        while offset < max_ofs {
            if cmp(key, at(hint_i - offset)) >= 0.0 { break; }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs { offset = max_ofs; }
        let tmp = last_ofs;
        last_ofs = hint_i - offset;
        offset = hint_i - tmp;
    } else {
        let max_ofs = len_i - hint_i;
        while offset < max_ofs {
            if cmp(key, at(hint_i + offset)) < 0.0 { break; }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs { offset = max_ofs; }
        last_ofs += hint_i;
        offset += hint_i;
    }
    last_ofs += 1;
    while last_ofs < offset {
        let m = last_ofs + ((offset - last_ofs) >> 1);
        if cmp(key, at(m)) < 0.0 { offset = m; } else { last_ofs = m + 1; }
    }
    offset as usize
}

impl<T: Clone, F: Fn(&T, &T) -> f64> State<'_, T, F> {
    fn c(&self, x: &T, y: &T) -> f64 { (self.cmp)(x, y) }

    fn binary_insertion_sort(&mut self, low: usize, start: usize, high: usize) {
        let mut start = if low == start { start + 1 } else { start };
        while start < high {
            let (mut left, mut right) = (low, start);
            let pivot = self.a[start].clone();
            while left < right {
                let mid = left + ((right - left) >> 1);
                if self.c(&pivot, &self.a[mid]) < 0.0 { right = mid; } else { left = mid + 1; }
            }
            let mut p = start;
            while p > left { self.a[p] = self.a[p - 1].clone(); p -= 1; }
            self.a[left] = pivot;
            start += 1;
        }
    }

    fn count_and_make_run(&mut self, low_arg: usize, high: usize) -> usize {
        let low = low_arg + 1;
        if low == high { return 1; }
        let mut run = 2;
        let descending = self.c(&self.a[low], &self.a[low - 1]) < 0.0;
        let mut prev = low;
        for idx in low + 1..high {
            let order = self.c(&self.a[idx], &self.a[prev]);
            if descending { if order >= 0.0 { break; } } else if order < 0.0 { break; }
            prev = idx;
            run += 1;
        }
        if descending { self.a[low_arg..low_arg + run].reverse(); }
        run
    }

    fn invariant(&self, n: usize) -> bool {
        if n < 2 { return true; }
        self.runs[n - 2].1 > self.runs[n - 1].1 + self.runs[n].1
    }

    fn merge_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if !self.invariant(n + 1) || !self.invariant(n) {
                if self.runs[n - 1].1 < self.runs[n + 1].1 { n -= 1; }
                self.merge_at(n);
            } else if self.runs[n].1 <= self.runs[n + 1].1 {
                self.merge_at(n);
            } else {
                break;
            }
        }
    }

    fn merge_force_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if n > 0 && self.runs[n - 1].1 < self.runs[n + 1].1 { n -= 1; }
            self.merge_at(n);
        }
    }

    fn merge_at(&mut self, i: usize) {
        let (mut base_a, mut len_a) = self.runs[i];
        let (base_b, mut len_b) = self.runs[i + 1];
        self.runs[i].1 = len_a + len_b;
        self.runs.remove(i + 1);
        let key = self.a[base_b].clone();
        let k = gallop_right(&self.cmp, self.a, &key, base_a, len_a, 0);
        base_a += k;
        len_a -= k;
        if len_a == 0 { return; }
        let key = self.a[base_a + len_a - 1].clone();
        len_b = gallop_left(&self.cmp, self.a, &key, base_b, len_b, len_b - 1);
        if len_b == 0 { return; }
        if len_a <= len_b { self.merge_low(base_a, len_a, base_b, len_b) } else { self.merge_high(base_a, len_a, base_b, len_b) }
    }

    fn merge_low(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let temp: Vec<T> = self.a[base_a..base_a + len_a].to_vec();
        let (mut dest, mut ct, mut cb) = (base_a, 0usize, base_b);
        self.a[dest] = self.a[cb].clone();
        dest += 1;
        cb += 1;
        // esito: true = Succeed, false = CopyB
        let succeed = 'outer: {
            len_b -= 1;
            if len_b == 0 { break 'outer true; }
            if len_a == 1 { break 'outer false; }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0usize, 0usize);
                loop {
                    if self.c(&self.a[cb], &temp[ct]) < 0.0 {
                        self.a[dest] = self.a[cb].clone();
                        dest += 1; cb += 1; wins_b += 1; len_b -= 1; wins_a = 0;
                        if len_b == 0 { break 'outer true; }
                        if wins_b >= min_gallop { break; }
                    } else {
                        self.a[dest] = temp[ct].clone();
                        dest += 1; ct += 1; wins_a += 1; len_a -= 1; wins_b = 0;
                        if len_a == 1 { break 'outer false; }
                        if wins_a >= min_gallop { break; }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP_WINS || wins_b >= MIN_GALLOP_WINS || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = self.a[cb].clone();
                    wins_a = gallop_right(&self.cmp, &temp, &key, ct, len_a, 0);
                    if wins_a > 0 {
                        for k in 0..wins_a { self.a[dest + k] = temp[ct + k].clone(); }
                        dest += wins_a; ct += wins_a; len_a -= wins_a;
                        if len_a == 1 { break 'outer false; }
                        if len_a == 0 { break 'outer true; }
                    }
                    self.a[dest] = self.a[cb].clone();
                    dest += 1; cb += 1; len_b -= 1;
                    if len_b == 0 { break 'outer true; }
                    let key = temp[ct].clone();
                    wins_b = gallop_left(&self.cmp, self.a, &key, cb, len_b, 0);
                    if wins_b > 0 {
                        for k in 0..wins_b { self.a[dest + k] = self.a[cb + k].clone(); }
                        dest += wins_b; cb += wins_b; len_b -= wins_b;
                        if len_b == 0 { break 'outer true; }
                    }
                    self.a[dest] = temp[ct].clone();
                    dest += 1; ct += 1; len_a -= 1;
                    if len_a == 1 { break 'outer false; }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if succeed {
            for k in 0..len_a { self.a[dest + k] = temp[ct + k].clone(); }
        } else {
            for k in 0..len_b { self.a[dest + k] = self.a[cb + k].clone(); }
            self.a[dest + len_b] = temp[ct].clone();
        }
    }

    fn merge_high(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let temp: Vec<T> = self.a[base_b..base_b + len_b].to_vec();
        // indici con segno: i cursori scendono fino a -1
        let mut dest = (base_b + len_b - 1) as isize;
        let mut ct = len_b as isize - 1;
        let mut ca = (base_a + len_a - 1) as isize;
        let ix = |i: isize| i as usize;
        self.a[ix(dest)] = self.a[ix(ca)].clone();
        dest -= 1; ca -= 1;
        // esito: true = Succeed, false = CopyA
        let succeed = 'outer: {
            len_a -= 1;
            if len_a == 0 { break 'outer true; }
            if len_b == 1 { break 'outer false; }
            let mut min_gallop = self.min_gallop;
            loop {
                let (mut wins_a, mut wins_b) = (0usize, 0usize);
                loop {
                    if self.c(&temp[ix(ct)], &self.a[ix(ca)]) < 0.0 {
                        self.a[ix(dest)] = self.a[ix(ca)].clone();
                        dest -= 1; ca -= 1; wins_a += 1; len_a -= 1; wins_b = 0;
                        if len_a == 0 { break 'outer true; }
                        if wins_a >= min_gallop { break; }
                    } else {
                        self.a[ix(dest)] = temp[ix(ct)].clone();
                        dest -= 1; ct -= 1; wins_b += 1; len_b -= 1; wins_a = 0;
                        if len_b == 1 { break 'outer false; }
                        if wins_b >= min_gallop { break; }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP_WINS || wins_b >= MIN_GALLOP_WINS || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = temp[ix(ct)].clone();
                    let k = gallop_right(&self.cmp, self.a, &key, base_a, len_a, len_a - 1);
                    wins_a = len_a - k;
                    if wins_a > 0 {
                        dest -= wins_a as isize; ca -= wins_a as isize;
                        for j in (0..wins_a).rev() { self.a[ix(dest + 1) + j] = self.a[ix(ca + 1) + j].clone(); }
                        len_a -= wins_a;
                        if len_a == 0 { break 'outer true; }
                    }
                    self.a[ix(dest)] = temp[ix(ct)].clone();
                    dest -= 1; ct -= 1; len_b -= 1;
                    if len_b == 1 { break 'outer false; }
                    let key = self.a[ix(ca)].clone();
                    let k = gallop_left(&self.cmp, &temp, &key, 0, len_b, len_b - 1);
                    wins_b = len_b - k;
                    if wins_b > 0 {
                        dest -= wins_b as isize; ct -= wins_b as isize;
                        for j in 0..wins_b { self.a[ix(dest + 1) + j] = temp[ix(ct + 1) + j].clone(); }
                        len_b -= wins_b;
                        if len_b == 1 { break 'outer false; }
                        if len_b == 0 { break 'outer true; }
                    }
                    self.a[ix(dest)] = self.a[ix(ca)].clone();
                    dest -= 1; ca -= 1; len_a -= 1;
                    if len_a == 0 { break 'outer true; }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if succeed {
            if len_b > 0 {
                let start = ix(dest - (len_b as isize - 1));
                for j in 0..len_b { self.a[start + j] = temp[j].clone(); }
            }
        } else {
            dest -= len_a as isize; ca -= len_a as isize;
            for j in (0..len_a).rev() { self.a[ix(dest + 1) + j] = self.a[ix(ca + 1) + j].clone(); }
            self.a[ix(dest)] = temp[ix(ct)].clone();
        }
    }
}

/// Array.prototype.sort(cmp) di V8 su una fetta senza `undefined` né buchi.
pub fn sort<T: Clone>(a: &mut [T], cmp: impl Fn(&T, &T) -> f64) {
    let length = a.len();
    if length < 2 { return; }
    let mut s = State { a, cmp, min_gallop: MIN_GALLOP_WINS, runs: Vec::new() };
    // sotto le 8 voci Node 26 fa solo l'inserimento binario dall'inizio, senza cercare corse (misurato contando
    // le comparazioni: 7 voci già in ordine ne costano 10, 8 voci 7). «Ti aspetta» ha quasi sempre meno di 8 voci.
    if length < SHORT {
        s.binary_insertion_sort(0, 0, length);
        return;
    }
    let (mut low, mut remaining) = (0, length);
    let min_run = min_run_length(remaining);
    while remaining != 0 {
        let mut run = s.count_and_make_run(low, low + remaining);
        if run < min_run {
            let forced = min_run.min(remaining);
            s.binary_insertion_sort(low, low + run, low + forced);
            run = forced;
        }
        s.runs.push((low, run));
        s.merge_collapse();
        low += run;
        remaining -= run;
    }
    s.merge_force_collapse();
}

#[cfg(test)]
mod tests {
    // Tabella scritta da Node: node tests/sort-cases.mjs > tests/sort-cases.json (SORT_CASES=<file> per un'altra).
    #[test]
    fn same_order_as_v8() {
        let text = std::env::var("SORT_CASES").map_or_else(|_| include_str!("../tests/sort-cases.json").to_string(), |f| std::fs::read_to_string(f).unwrap());
        let cases: serde_json::Value = serde_json::from_str(&text).unwrap();
        for (n, c) in cases.as_array().unwrap().iter().enumerate() {
            let mut items: Vec<(usize, serde_json::Value)> = c["items"].as_array().unwrap().iter().cloned().enumerate().collect();
            super::sort(&mut items, |a, b| crate::attesa::by_urgency(&a.1, &b.1));
            let got: Vec<u64> = items.iter().map(|x| x.0 as u64).collect();
            let want: Vec<u64> = c["once"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
            assert_eq!(got, want, "caso {n}, {} voci", want.len());
        }
    }
}
