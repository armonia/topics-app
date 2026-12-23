//! Orologio a muro del dispositivo e i testi it-IT che l'hub costruisce da lì (`toLocaleDateString`/`toLocaleTimeString`
//! dei moduli Node). Il fuso è quello del dispositivo, riletto a ogni uso (`hub_core::fuso::device_tz`): il servizio
//! resta su per giorni mentre l'utente viaggia e la cache del fuso della libc non vede il cambio.
use hub_core::fuso::{self, Local};

pub struct Wall {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: i64,
    pub minute: i64,
    /// 0 = Sunday.
    pub weekday: i64,
}

impl From<Local> for Wall {
    fn from(l: Local) -> Self {
        Wall { year: l.year, month: l.month, day: l.day, hour: l.hour, minute: l.minute, weekday: l.weekday }
    }
}

/// Ora a muro di un istante nel fuso del dispositivo.
pub fn wall(utc_ms: f64) -> Wall {
    fuso::local(utc_ms).into()
}

/// Ora a muro di un istante in un fuso dato per nome.
pub fn wall_in(utc_ms: f64, zone: &str) -> Wall {
    fuso::local_in(utc_ms, zone).into()
}

impl Wall {
    pub fn same_day(&self, o: &Wall) -> bool {
        (self.year, self.month, self.day) == (o.year, o.month, o.day)
    }

    /// `09:44`
    pub fn hm(&self) -> String {
        format!("{:02}:{:02}", self.hour, self.minute)
    }

    /// `mer`, without the dot some ICU versions add.
    pub fn weekday_short(&self) -> &'static str {
        ["dom", "lun", "mar", "mer", "gio", "ven", "sab"][self.weekday as usize]
    }

    /// `11/11`
    pub fn dm(&self) -> String {
        format!("{:02}/{:02}", self.day, self.month)
    }

    /// `11/11/26, 09:44` (dateStyle and timeStyle short)
    pub fn short_stamp(&self) -> String {
        format!("{:02}/{:02}/{:02}, {}", self.day, self.month, self.year.rem_euclid(100), self.hm())
    }

    /// `mer 11/11, 09:44`
    pub fn weekday_stamp(&self) -> String {
        format!("{} {}, {}", self.weekday_short(), self.dm(), self.hm())
    }
}

/// `Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 })`: comma, one decimal at most, half away from zero on the
/// shortest decimal text of the number (as ICU does: 0.35 gives 0,4).
pub fn pct_text(v: f64) -> String {
    if !v.is_finite() {
        return if v.is_nan() { "NaN".into() } else if v > 0.0 { "∞".into() } else { "-∞".into() };
    }
    let neg = v < 0.0;
    let s = format!("{}", v.abs());
    let (int, frac) = s.split_once('.').unwrap_or((&s, ""));
    let mut digits: Vec<u8> = int.bytes().map(|b| b - b'0').collect();
    let first = frac.bytes().next().map(|b| b - b'0');
    let round_up = frac.bytes().nth(1).is_some_and(|b| b >= b'5');
    let mut tenth = first.unwrap_or(0);
    if round_up {
        tenth += 1;
        if tenth == 10 {
            tenth = 0;
            let mut i = digits.len();
            loop {
                if i == 0 {
                    digits.insert(0, 1);
                    break;
                }
                i -= 1;
                if digits[i] == 9 { digits[i] = 0 } else { digits[i] += 1; break }
            }
        }
    }
    let mut out: String = digits.iter().map(|d| (d + b'0') as char).collect();
    if tenth != 0 {
        out.push(',');
        out.push((tenth + b'0') as char);
    }
    // ICU keeps the sign also when the rounding gives zero ("-0")
    if neg { format!("-{out}") } else { out }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn number_text_matches_intl() {
        for (v, t) in [(0.25, "0,3"), (0.35, "0,4"), (12.5, "12,5"), (12.0, "12"), (1234.56, "1234,6"), (0.05, "0,1"), (2.25, "2,3"), (-0.25, "-0,3"), (9.96, "10"), (99.95, "100"), (0.0, "0"), (68.0, "68"), (0.04, "0"), (-0.04, "-0")] {
            assert_eq!(pct_text(v), t, "{v}");
        }
    }
}
