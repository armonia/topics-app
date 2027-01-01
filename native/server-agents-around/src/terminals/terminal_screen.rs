//! `server/lib/terminal-screen.ts`: the SCREEN of a terminal, not its
//! scrollback. The stream is replayed on a throw-away grid and read back.
//!
//! The TypeScript uses `@xterm/headless`. Here the escape sequences are parsed
//! by `vte` and the grid follows xterm's own rules (its quirks included:
//! Unicode 6 widths, pending wrap, origin mode). `parity-terminals.test.ts`
//! compares the two on fixed and random streams.

use vte::{Params, Perform};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalScreen {
    pub lines: Vec<String>,
    pub cursor_row: usize,
    pub cursor_col: usize,
    pub cols: usize,
    pub rows: usize,
}

const DEFAULT_COLS: usize = 120;
const DEFAULT_ROWS: usize = 30;
/// A guard the TypeScript does not have: a session size is a `u16` at most.
const MAX_SIDE: usize = 2000;

pub fn render_screen(stream: &str, cols: Option<usize>, rows: Option<usize>, trim_trailing_blank_lines: bool) -> TerminalScreen {
    let cols = cols.filter(|&c| c > 0).unwrap_or(DEFAULT_COLS).min(MAX_SIDE);
    let rows = rows.filter(|&r| r > 0).unwrap_or(DEFAULT_ROWS).min(MAX_SIDE);
    // The emulator refuses a terminal narrower than 2 or shorter than 1.
    let mut grid = Grid::new(cols.max(2), rows);
    let mut parser = vte::Parser::new();
    parser.advance(&mut grid, expand_c1(stream).as_bytes());
    let lines: Vec<String> = grid.buf.lines.iter().map(line_text).collect();
    TerminalScreen {
        cursor_row: grid.buf.y,
        cursor_col: grid.buf.x,
        lines: if trim_trailing_blank_lines { trim_trailing_blank(lines) } else { lines },
        cols,
        rows,
    }
}

/// Drops ONLY the trailing blank lines: the ones in the middle are content.
pub fn trim_trailing_blank(mut lines: Vec<String>) -> Vec<String> {
    while lines.last().is_some_and(|l| super::js::trim(l).is_empty()) {
        lines.pop();
    }
    lines
}

pub fn screen_to_text(screen: &TerminalScreen) -> String {
    screen.lines.join("\n")
}

/// C1 controls arrive as characters; each is the same as ESC plus a final byte.
fn expand_c1(stream: &str) -> String {
    let mut out = String::with_capacity(stream.len());
    for c in stream.chars() {
        match c {
            '\u{80}'..='\u{9f}' => {
                out.push('\x1b');
                out.push(char::from((c as u32 - 0x40) as u8));
            }
            '\x7f' => {}
            _ => out.push(c),
        }
    }
    out
}

#[derive(Clone, PartialEq)]
struct Cell {
    text: String,
    width: u8,
}

impl Cell {
    fn blank() -> Cell {
        Cell { text: String::new(), width: 1 }
    }
}

type Line = Vec<Cell>;

fn line_text(line: &Line) -> String {
    let end = line.iter().enumerate().rev().find(|(_, c)| !c.text.is_empty()).map_or(0, |(i, c)| i + usize::from(c.width));
    let mut out = String::new();
    let mut x = 0;
    while x < end.min(line.len()) {
        let cell = &line[x];
        out.push_str(if cell.text.is_empty() { " " } else { &cell.text });
        x += usize::from(cell.width.max(1));
    }
    out
}

#[derive(Clone, Copy, Default)]
struct Charsets {
    g: [u8; 4],
    level: usize,
    /// The set in force. Restoring a cursor changes it and leaves `g` alone.
    current: u8,
}

impl Charsets {
    fn designate(&mut self, slot: usize, set: u8) {
        self.g[slot] = set;
        if self.level == slot {
            self.current = set;
        }
    }

    fn shift(&mut self, level: usize) {
        self.level = level;
        self.current = self.g[level];
    }
}

struct Buffer {
    lines: Vec<Line>,
    x: usize,
    y: usize,
    top: usize,
    bottom: usize,
    saved_x: usize,
    saved_y: usize,
    saved_charset: u8,
    tabs: Vec<bool>,
}

impl Buffer {
    fn new(cols: usize, rows: usize) -> Buffer {
        Buffer {
            lines: vec![vec![Cell::blank(); cols]; rows],
            x: 0,
            y: 0,
            top: 0,
            bottom: rows - 1,
            saved_x: 0,
            saved_y: 0,
            saved_charset: 0,
            tabs: (0..cols).map(|i| i % 8 == 0).collect(),
        }
    }
}

struct Grid {
    cols: usize,
    rows: usize,
    buf: Buffer,
    /// The buffer not on screen: the normal one while the alternate is active.
    other: Buffer,
    alternate: bool,
    origin: bool,
    wrap: bool,
    insert: bool,
    convert_eol: bool,
    charsets: Charsets,
    /// Width of the last printed character, while nothing else came after it.
    preceding: Option<u8>,
    /// Inside a run of printable characters, which xterm handles as one.
    in_run: bool,
}

impl Grid {
    fn new(cols: usize, rows: usize) -> Grid {
        Grid {
            cols,
            rows,
            buf: Buffer::new(cols, rows),
            other: Buffer::new(cols, rows),
            alternate: false,
            origin: false,
            wrap: true,
            insert: false,
            convert_eol: false,
            charsets: Charsets::default(),
            preceding: None,
            in_run: false,
        }
    }

    fn blank_line(&self) -> Line {
        vec![Cell::blank(); self.cols]
    }

    fn restrict(&mut self, max_col: usize) {
        self.buf.x = self.buf.x.min(max_col);
        self.buf.y = if self.origin { self.buf.y.clamp(self.buf.top, self.buf.bottom) } else { self.buf.y.min(self.rows - 1) };
    }

    fn set_cursor(&mut self, x: i64, y: i64) {
        let y = if self.origin { self.buf.top as i64 + y } else { y };
        self.buf.x = x.max(0) as usize;
        self.buf.y = y.max(0) as usize;
        self.restrict(self.cols - 1);
    }

    fn move_cursor(&mut self, dx: i64, dy: i64) {
        self.restrict(self.cols - 1);
        self.set_cursor(self.buf.x as i64 + dx, self.buf.y as i64 + dy);
    }

    fn cursor_up(&mut self, n: i64) {
        let room = self.buf.y as i64 - self.buf.top as i64;
        self.move_cursor(0, -if room >= 0 { room.min(n) } else { n });
    }

    fn cursor_down(&mut self, n: i64) {
        let room = self.buf.bottom as i64 - self.buf.y as i64;
        self.move_cursor(0, if room >= 0 { room.min(n) } else { n });
    }

    /// Scrolls the region up: the top line leaves, a blank one enters below.
    fn scroll_up(&mut self) {
        let blank = self.blank_line();
        self.buf.lines.remove(self.buf.top);
        self.buf.lines.insert(self.buf.bottom, blank);
    }

    fn scroll_down(&mut self) {
        let blank = self.blank_line();
        self.buf.lines.remove(self.buf.bottom);
        self.buf.lines.insert(self.buf.top, blank);
    }

    fn down_one(&mut self) {
        self.buf.y += 1;
        if self.buf.y == self.buf.bottom + 1 {
            self.buf.y -= 1;
            self.scroll_up();
        } else if self.buf.y >= self.rows {
            self.buf.y = self.rows - 1;
        }
    }

    fn line_feed(&mut self) {
        if self.convert_eol {
            self.buf.x = 0;
        }
        self.down_one();
        if self.buf.x >= self.cols {
            self.buf.x -= 1;
        }
    }

    fn index(&mut self) {
        self.restrict(self.cols - 1);
        self.down_one();
        self.restrict(self.cols - 1);
    }

    fn reverse_index(&mut self) {
        self.restrict(self.cols - 1);
        if self.buf.y == self.buf.top {
            self.scroll_down();
        } else {
            self.buf.y = self.buf.y.saturating_sub(1);
            self.restrict(self.cols - 1);
        }
    }

    fn save_cursor(&mut self) {
        self.buf.saved_x = self.buf.x;
        self.buf.saved_y = self.buf.y;
        self.buf.saved_charset = self.charsets.current;
    }

    fn restore_cursor(&mut self) {
        self.buf.x = self.buf.saved_x;
        self.buf.y = self.buf.saved_y;
        self.charsets.current = self.buf.saved_charset;
        self.restrict(self.cols - 1);
    }

    /// Blanks `[start, end)` of a row, taking wide characters cut in half along.
    fn replace(&mut self, row: usize, start: usize, end: usize) {
        let cols = self.cols;
        let line = &mut self.buf.lines[row];
        if start > 0 && start <= cols && line[start - 1].width == 2 {
            line[start - 1] = Cell::blank();
        }
        if end > 0 && end < cols && line[end - 1].width == 2 {
            line[end] = Cell::blank();
        }
        for cell in line.iter_mut().take(end.min(cols)).skip(start) {
            *cell = Cell::blank();
        }
    }

    fn insert_cells(&mut self, pos: usize, n: usize) {
        let cols = self.cols;
        let line = &mut self.buf.lines[self.buf.y];
        let pos = pos % cols;
        if pos > 0 && line[pos - 1].width == 2 {
            line[pos - 1] = Cell::blank();
        }
        for _ in 0..n.min(cols - pos) {
            line.pop();
            line.insert(pos, Cell::blank());
        }
        if line[cols - 1].width == 2 {
            line[cols - 1] = Cell::blank();
        }
    }

    fn delete_cells(&mut self, pos: usize, n: usize) {
        let cols = self.cols;
        let line = &mut self.buf.lines[self.buf.y];
        let pos = pos % cols;
        for _ in 0..n.min(cols - pos) {
            line.remove(pos);
            line.push(Cell::blank());
        }
        if pos > 0 && line[pos - 1].width == 2 {
            line[pos - 1] = Cell::blank();
        }
        if line[pos].width == 0 && line[pos].text.is_empty() {
            line[pos] = Cell::blank();
        }
    }

    fn put(&mut self, c: char) {
        let c = self.translate(c);
        let code = c as u32;
        let mut width = width_v6(code);
        let preceding = self.preceding;
        let join = width == 0 && preceding.is_some();
        let mut old_width = 0;
        if join {
            old_width = preceding.unwrap_or(0);
            width = width.max(old_width);
        }
        // A lone combining mark leaves nothing for the next one to join.
        self.preceding = (width > 0 || join).then_some(width);
        if code == 0 {
            return;
        }

        // Printing over the second half of a wide character drops the first;
        // xterm looks only where the run starts.
        let x = self.buf.x;
        if !std::mem::replace(&mut self.in_run, true) && x > 0 && x <= self.cols && self.buf.lines[self.buf.y][x - 1].width == 2 {
            self.buf.lines[self.buf.y][x - 1] = Cell::blank();
        }

        if self.buf.x + usize::from(width) - usize::from(old_width) > self.cols {
            if self.wrap {
                let old_row = self.buf.y;
                let old_col = (self.buf.x - usize::from(old_width)).min(self.cols);
                let carried: Vec<Cell> = self.buf.lines[old_row][old_col..self.cols].iter().take(usize::from(old_width)).cloned().collect();
                for cell in self.buf.lines[old_row].iter_mut().skip(old_col) {
                    *cell = Cell::blank();
                }
                self.buf.x = usize::from(old_width);
                self.down_one();
                for (i, cell) in carried.into_iter().enumerate() {
                    self.buf.lines[self.buf.y][i] = cell;
                }
            } else {
                self.buf.x = self.cols - 1;
                if width == 2 {
                    return;
                }
            }
        }

        let y = self.buf.y;
        if join && self.buf.x > 0 {
            let back = if self.buf.lines[y][self.buf.x - 1].width != 0 { 1 } else { 2 };
            if let Some(i) = self.buf.x.checked_sub(back) {
                let cell = &mut self.buf.lines[y][i];
                cell.text.push(c);
                cell.width = width;
            }
            for _ in 0..width.saturating_sub(old_width) {
                if self.buf.x < self.cols {
                    self.buf.lines[y][self.buf.x] = Cell { text: String::new(), width: 0 };
                    self.buf.x += 1;
                }
            }
            return;
        }

        if self.insert {
            self.insert_cells(self.buf.x, usize::from(width - old_width));
        }
        if self.buf.x < self.cols {
            self.buf.lines[y][self.buf.x] = Cell { text: c.to_string(), width };
        }
        self.buf.x += 1;
        for _ in 1..width {
            if self.buf.x < self.cols {
                self.buf.lines[y][self.buf.x] = Cell { text: String::new(), width: 0 };
            }
            self.buf.x += 1;
        }
        let x = self.buf.x;
        if x < self.cols && self.buf.lines[y][x].width == 0 && self.buf.lines[y][x].text.is_empty() {
            self.buf.lines[y][x] = Cell::blank();
        }
    }

    fn end_run(&mut self) {
        self.preceding = None;
        self.in_run = false;
    }

    fn translate(&self, c: char) -> char {
        match self.charsets.current {
            b'0' => dec_graphics(c),
            b'A' if c == '#' => '£',
            _ => c,
        }
    }

    fn switch_buffer(&mut self, alternate: bool) {
        if self.alternate == alternate {
            return;
        }
        self.alternate = alternate;
        std::mem::swap(&mut self.buf, &mut self.other);
        // The cursor travels with the switch; the alternate screen starts empty.
        self.buf.x = self.other.x;
        self.buf.y = self.other.y;
        if !alternate {
            // Leaving it, the alternate screen is wiped: lines, region and tab
            // stops; only its saved cursor survives.
            let left = std::mem::replace(&mut self.other, Buffer::new(self.cols, self.rows));
            (self.other.saved_x, self.other.saved_y, self.other.saved_charset) = (left.saved_x, left.saved_y, left.saved_charset);
        }
    }

    fn private_mode(&mut self, mode: u16, on: bool) {
        match mode {
            6 => {
                self.origin = on;
                self.set_cursor(0, 0);
            }
            7 => self.wrap = on,
            47 | 1047 => self.switch_buffer(on),
            1048 if on => self.save_cursor(),
            1048 => self.restore_cursor(),
            1049 if on => {
                self.save_cursor();
                self.switch_buffer(true);
            }
            1049 => {
                self.switch_buffer(false);
                self.restore_cursor();
            }
            _ => {}
        }
    }

    fn soft_reset(&mut self) {
        self.buf.top = 0;
        self.buf.bottom = self.rows - 1;
        self.charsets = Charsets::default();
        self.buf.saved_x = 0;
        self.buf.saved_y = 0;
        self.buf.saved_charset = 0;
        self.origin = false;
        self.wrap = true;
        self.insert = false;
    }

    fn erase_in_display(&mut self, mode: u16) {
        self.restrict(self.cols);
        let (x, y) = (self.buf.x, self.buf.y);
        match mode {
            0 => {
                self.replace(y, x, self.cols);
                for row in y + 1..self.rows {
                    self.buf.lines[row] = self.blank_line();
                }
            }
            1 => {
                self.replace(y, 0, x + 1);
                for row in 0..y {
                    self.buf.lines[row] = self.blank_line();
                }
            }
            2 => self.buf.lines = vec![self.blank_line(); self.rows],
            _ => {}
        }
    }
}

impl Perform for Grid {
    fn print(&mut self, c: char) {
        self.put(c);
    }

    fn execute(&mut self, byte: u8) {
        self.end_run();
        match byte {
            8 => {
                self.restrict(self.cols - 1);
                self.buf.x = self.buf.x.saturating_sub(1);
            }
            9 => {
                if self.buf.x < self.cols {
                    let mut x = self.buf.x + 1;
                    while x < self.cols && !self.buf.tabs[x] {
                        x += 1;
                    }
                    self.buf.x = x.min(self.cols - 1);
                }
            }
            10..=12 => self.line_feed(),
            13 => self.buf.x = 0,
            14 => self.charsets.shift(1),
            15 => self.charsets.shift(0),
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], _ignore: bool, byte: u8) {
        self.end_run();
        match (intermediates.first(), byte) {
            (None, b'7') => self.save_cursor(),
            (None, b'8') => self.restore_cursor(),
            (None, b'D') => self.index(),
            (None, b'E') => {
                self.buf.x = 0;
                self.index();
            }
            (None, b'M') => self.reverse_index(),
            (None, b'H') => {
                if let Some(stop) = self.buf.tabs.get_mut(self.buf.x) {
                    *stop = true;
                }
            }
            (None, b'c') => *self = Grid::new(self.cols, self.rows),
            (None, b'n') => self.charsets.shift(2),
            (None, b'o') => self.charsets.shift(3),
            (Some(b'('), set) => self.charsets.designate(0, set),
            (Some(b')') | Some(b'-'), set) => self.charsets.designate(1, set),
            (Some(b'*') | Some(b'.'), set) => self.charsets.designate(2, set),
            (Some(b'+'), set) => self.charsets.designate(3, set),
            (Some(b'#'), b'8') => {
                self.buf.top = 0;
                self.buf.bottom = self.rows - 1;
                self.set_cursor(0, 0);
                let line = vec![Cell { text: "E".into(), width: 1 }; self.cols];
                self.buf.lines = vec![line; self.rows];
            }
            _ => {}
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], _ignore: bool, action: char) {
        let preceding = self.preceding;
        self.end_run();
        let list: Vec<u16> = params.iter().map(|p| p.first().copied().unwrap_or(0)).collect();
        let first = list.first().copied().unwrap_or(0);
        let n = i64::from(first.max(1));
        let second = list.get(1).copied().unwrap_or(0);
        match (intermediates.first(), action) {
            (Some(b'?'), 'h' | 'l') => {
                for &mode in &list {
                    self.private_mode(mode, action == 'h');
                }
            }
            (Some(b'?'), 'J') => self.erase_in_display(first),
            (Some(b'!'), 'p') => self.soft_reset(),
            (None, 'h' | 'l') => {
                for &mode in &list {
                    match mode {
                        4 => self.insert = action == 'h',
                        20 => self.convert_eol = action == 'h',
                        _ => {}
                    }
                }
            }
            (None, '@') => {
                self.restrict(self.cols - 1);
                self.insert_cells(self.buf.x, n as usize);
            }
            (None, 'A') => self.cursor_up(n),
            (None, 'B') => self.cursor_down(n),
            (None, 'e') => self.move_cursor(0, n),
            (None, 'C' | 'a') => self.move_cursor(n, 0),
            (None, 'D') => self.move_cursor(-n, 0),
            (None, 'E') => {
                self.cursor_down(n);
                self.buf.x = 0;
            }
            (None, 'F') => {
                self.cursor_up(n);
                self.buf.x = 0;
            }
            (None, 'G' | '`') => self.set_cursor(n - 1, self.buf.y as i64),
            (None, 'H' | 'f') => self.set_cursor(i64::from(second.max(1)) - 1, n - 1),
            (None, 'd') => self.set_cursor(self.buf.x as i64, n - 1),
            (None, 'I') => {
                for _ in 0..n.min(self.cols as i64) {
                    self.execute(9);
                }
            }
            (None, 'Z') => {
                if self.buf.x < self.cols {
                    for _ in 0..n.min(self.cols as i64) {
                        let mut x = self.buf.x.saturating_sub(1);
                        while x > 0 && !self.buf.tabs[x] {
                            x -= 1;
                        }
                        self.buf.x = x;
                    }
                }
            }
            (None, 'J') => self.erase_in_display(first),
            (None | Some(b'?'), 'K') => {
                self.restrict(self.cols);
                let (x, y) = (self.buf.x, self.buf.y);
                match first {
                    0 => self.replace(y, x, self.cols),
                    1 => self.replace(y, 0, x + 1),
                    2 => self.replace(y, 0, self.cols),
                    _ => {}
                }
            }
            (None, 'L' | 'M') => {
                self.restrict(self.cols - 1);
                if self.buf.y >= self.buf.top && self.buf.y <= self.buf.bottom {
                    for _ in 0..n.min(self.rows as i64) {
                        let blank = self.blank_line();
                        if action == 'L' {
                            self.buf.lines.remove(self.buf.bottom);
                            self.buf.lines.insert(self.buf.y, blank);
                        } else {
                            self.buf.lines.remove(self.buf.y);
                            self.buf.lines.insert(self.buf.bottom, blank);
                        }
                    }
                    self.buf.x = 0;
                }
            }
            (None, 'P') => {
                self.restrict(self.cols - 1);
                self.delete_cells(self.buf.x, n as usize);
            }
            (None, 'X') => {
                self.restrict(self.cols - 1);
                let (x, y) = (self.buf.x, self.buf.y);
                self.replace(y, x, x + n as usize);
            }
            (None, 'S') => (0..n.min(self.rows as i64)).for_each(|_| self.scroll_up()),
            (None, 'T') => (0..n.min(self.rows as i64)).for_each(|_| self.scroll_down()),
            (None, 'b') => {
                let Some(width) = preceding else { return };
                let x = self.buf.x.checked_sub(usize::from(width));
                let text = x.and_then(|x| self.buf.lines[self.buf.y].get(x)).map(|c| c.text.clone()).unwrap_or_default();
                self.preceding = Some(width);
                for _ in 0..n {
                    text.chars().for_each(|c| self.put(c));
                }
                self.end_run();
            }
            (None, 'g') => match first {
                0 => {
                    if let Some(stop) = self.buf.tabs.get_mut(self.buf.x) {
                        *stop = false;
                    }
                }
                3 => self.buf.tabs.iter_mut().for_each(|t| *t = false),
                _ => {}
            },
            (None, 'r') => {
                let top = usize::from(first.max(1));
                let mut bottom = usize::from(second);
                if list.len() < 2 || bottom > self.rows || bottom == 0 {
                    bottom = self.rows;
                }
                if bottom > top {
                    self.buf.top = top - 1;
                    self.buf.bottom = bottom - 1;
                    self.set_cursor(0, 0);
                }
            }
            (None, 's') => self.save_cursor(),
            (None, 'u') => self.restore_cursor(),
            _ => {}
        }
    }

    fn osc_dispatch(&mut self, _params: &[&[u8]], _bell: bool) {
        self.end_run();
    }

    fn hook(&mut self, _params: &Params, _intermediates: &[u8], _ignore: bool, _action: char) {
        self.end_run();
    }
}

fn dec_graphics(c: char) -> char {
    const FROM: &str = "`abcdefghijklmnopqrstuvwxyz{|}~";
    const TO: &str = "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
    FROM.chars().position(|f| f == c).and_then(|i| TO.chars().nth(i)).unwrap_or(c)
}

/// xterm's default width table (Unicode 6): emoji outside the BMP are narrow.
fn width_v6(code: u32) -> u8 {
    const BMP_COMBINING: &[(u32, u32)] = &[
        (0x0300, 0x036F), (0x0483, 0x0486), (0x0488, 0x0489), (0x0591, 0x05BD), (0x05BF, 0x05BF), (0x05C1, 0x05C2), (0x05C4, 0x05C5), (0x05C7, 0x05C7),
        (0x0600, 0x0603), (0x0610, 0x0615), (0x064B, 0x065E), (0x0670, 0x0670), (0x06D6, 0x06E4), (0x06E7, 0x06E8), (0x06EA, 0x06ED), (0x070F, 0x070F),
        (0x0711, 0x0711), (0x0730, 0x074A), (0x07A6, 0x07B0), (0x07EB, 0x07F3), (0x0901, 0x0902), (0x093C, 0x093C), (0x0941, 0x0948), (0x094D, 0x094D),
        (0x0951, 0x0954), (0x0962, 0x0963), (0x0981, 0x0981), (0x09BC, 0x09BC), (0x09C1, 0x09C4), (0x09CD, 0x09CD), (0x09E2, 0x09E3), (0x0A01, 0x0A02),
        (0x0A3C, 0x0A3C), (0x0A41, 0x0A42), (0x0A47, 0x0A48), (0x0A4B, 0x0A4D), (0x0A70, 0x0A71), (0x0A81, 0x0A82), (0x0ABC, 0x0ABC), (0x0AC1, 0x0AC5),
        (0x0AC7, 0x0AC8), (0x0ACD, 0x0ACD), (0x0AE2, 0x0AE3), (0x0B01, 0x0B01), (0x0B3C, 0x0B3C), (0x0B3F, 0x0B3F), (0x0B41, 0x0B43), (0x0B4D, 0x0B4D),
        (0x0B56, 0x0B56), (0x0B82, 0x0B82), (0x0BC0, 0x0BC0), (0x0BCD, 0x0BCD), (0x0C3E, 0x0C40), (0x0C46, 0x0C48), (0x0C4A, 0x0C4D), (0x0C55, 0x0C56),
        (0x0CBC, 0x0CBC), (0x0CBF, 0x0CBF), (0x0CC6, 0x0CC6), (0x0CCC, 0x0CCD), (0x0CE2, 0x0CE3), (0x0D41, 0x0D43), (0x0D4D, 0x0D4D), (0x0DCA, 0x0DCA),
        (0x0DD2, 0x0DD4), (0x0DD6, 0x0DD6), (0x0E31, 0x0E31), (0x0E34, 0x0E3A), (0x0E47, 0x0E4E), (0x0EB1, 0x0EB1), (0x0EB4, 0x0EB9), (0x0EBB, 0x0EBC),
        (0x0EC8, 0x0ECD), (0x0F18, 0x0F19), (0x0F35, 0x0F35), (0x0F37, 0x0F37), (0x0F39, 0x0F39), (0x0F71, 0x0F7E), (0x0F80, 0x0F84), (0x0F86, 0x0F87),
        (0x0F90, 0x0F97), (0x0F99, 0x0FBC), (0x0FC6, 0x0FC6), (0x102D, 0x1030), (0x1032, 0x1032), (0x1036, 0x1037), (0x1039, 0x1039), (0x1058, 0x1059),
        (0x1160, 0x11FF), (0x135F, 0x135F), (0x1712, 0x1714), (0x1732, 0x1734), (0x1752, 0x1753), (0x1772, 0x1773), (0x17B4, 0x17B5), (0x17B7, 0x17BD),
        (0x17C6, 0x17C6), (0x17C9, 0x17D3), (0x17DD, 0x17DD), (0x180B, 0x180D), (0x18A9, 0x18A9), (0x1920, 0x1922), (0x1927, 0x1928), (0x1932, 0x1932),
        (0x1939, 0x193B), (0x1A17, 0x1A18), (0x1B00, 0x1B03), (0x1B34, 0x1B34), (0x1B36, 0x1B3A), (0x1B3C, 0x1B3C), (0x1B42, 0x1B42), (0x1B6B, 0x1B73),
        (0x1DC0, 0x1DCA), (0x1DFE, 0x1DFF), (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x2063), (0x206A, 0x206F), (0x20D0, 0x20EF), (0x302A, 0x302F),
        (0x3099, 0x309A), (0xA806, 0xA806), (0xA80B, 0xA80B), (0xA825, 0xA826), (0xFB1E, 0xFB1E), (0xFE00, 0xFE0F), (0xFE20, 0xFE23), (0xFEFF, 0xFEFF),
        (0xFFF9, 0xFFFB),
    ];
    const HIGH_COMBINING: &[(u32, u32)] = &[
        (0x10A01, 0x10A03), (0x10A05, 0x10A06), (0x10A0C, 0x10A0F), (0x10A38, 0x10A3A), (0x10A3F, 0x10A3F), (0x1D167, 0x1D169), (0x1D173, 0x1D182),
        (0x1D185, 0x1D18B), (0x1D1AA, 0x1D1AD), (0x1D242, 0x1D244), (0xE0001, 0xE0001), (0xE0020, 0xE007F), (0xE0100, 0xE01EF),
    ];
    const WIDE: &[(u32, u32)] = &[
        (0x1100, 0x115F), (0x2329, 0x232A), (0x2E80, 0x303E), (0x3040, 0xA4CF), (0xAC00, 0xD7A3), (0xF900, 0xFAFF), (0xFE10, 0xFE19), (0xFE30, 0xFE6F),
        (0xFF00, 0xFF60), (0xFFE0, 0xFFE6), (0x20000, 0x2FFFD), (0x30000, 0x3FFFD),
    ];
    let within = |table: &[(u32, u32)]| table.iter().any(|&(a, b)| code >= a && code <= b);
    if code < 32 || (0x7f..0xa0).contains(&code) {
        0
    } else if code < 127 {
        1
    } else if within(if code < 0x10000 { BMP_COMBINING } else { HIGH_COMBINING }) {
        0
    } else if within(WIDE) {
        2
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(stream: &str, cols: usize, rows: usize) -> Vec<String> {
        render_screen(stream, Some(cols), Some(rows), true).lines
    }

    /// @covers TERM-06
    #[test]
    fn redraw_in_place_leaves_only_the_last_version() {
        assert_eq!(lines("progress 10%\rprogress 99%", 40, 5), ["progress 99%"]);
        assert_eq!(lines("> one\r\n  two\x1b[1A\r\x1b[2K  one\r\n> two", 40, 5), ["  one", "> two"]);
        assert_eq!(lines("old\x1b[2J\x1b[Hnew", 40, 5), ["new"]);
        assert_eq!(lines("a\r\n\r\nb", 40, 5), ["a", "", "b"]);
    }

    #[test]
    fn defaults_cursor_and_wrap() {
        let s = render_screen("abc", None, Some(0), true);
        assert_eq!((s.cols, s.rows, s.cursor_row, s.cursor_col), (120, 30, 0, 3));
        assert_eq!(lines("abcdef", 4, 3), ["abcd", "ef"]);
        assert_eq!(render_screen("x", Some(10), Some(3), false).lines, ["x", "", ""]);
        assert_eq!(lines("\x1b(0lqk\x1b(B|", 10, 2), ["┌─┐|"]);
        assert_eq!(screen_to_text(&render_screen("a\r\nb", Some(9), Some(3), true)), "a\nb");
    }
}
