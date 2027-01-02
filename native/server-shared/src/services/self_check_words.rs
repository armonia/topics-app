//! The numbers of the self-check as a person reads them: Italian decimals, the
//! right singular, days once the hours are many. The round that writes the voices
//! and the route that reads them both take the words from here.

/// One decimal at most, with a comma.
fn number(n: f64) -> String {
    ((n * 10.0 + 0.5).floor() / 10.0).to_string().replace('.', ",")
}

pub fn counted(n: f64, one: &str, many: &str) -> String {
    format!("{} {}", number(n), if number(n) == "1" { one } else { many })
}

pub fn hour_words(hours: f64) -> String {
    counted(hours, "ora", "ore")
}

/// The time lost: in hours, and in whole days from two days on.
pub fn lost_words(hours: f64) -> String {
    if hours >= 48.0 {
        return format!("{} giorni persi", (hours / 24.0).round()); // allow-italian: self-check row
    }
    counted(hours, "ora persa", "ore perse") // allow-italian: self-check row
}

/// The cards that stand still, `green` of them waiting only to be merged.
pub fn still_cards(stuck: usize, green: usize) -> String {
    let still = counted(stuck as f64, "card ferma", "card ferme"); // allow-italian: self-check row
    if green == 0 {
        return still;
    }
    format!("{still} ({} da unire)", counted(green as f64, "verde", "verdi")) // allow-italian: self-check row
}

pub fn bounced(n: usize) -> String {
    counted(n as f64, "rimbalzo", "rimbalzi") // allow-italian: self-check row
}

/// The declared proofs: how many are red, or how many are green.
pub fn proof_words(red: usize, all: usize) -> String {
    match red {
        0 => counted(all as f64, "prova verde", "prove verdi"), // allow-italian: self-check row
        1 => format!("1 prova su {all} rossa"), // allow-italian: self-check row
        _ => format!("{red} prove su {all} rosse"), // allow-italian: self-check row
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers AGENTS-NOW-03
    #[test]
    fn italian_decimals_the_singular_where_there_is_one_days_from_two_on() {
        assert_eq!(
            [0.25, 1.0, 2.5, 47.9, 48.0, 1100.1].map(lost_words),
            ["0,3 ore perse", "1 ora persa", "2,5 ore perse", "47,9 ore perse", "2 giorni persi", "46 giorni persi"]
        );
        assert_eq!([1.0, 9.0].map(hour_words), ["1 ora", "9 ore"]);
        assert_eq!([still_cards(1, 0), still_cards(3, 1)], ["1 card ferma", "3 card ferme (1 verde da unire)"]);
        assert_eq!([bounced(1), bounced(10)], ["1 rimbalzo", "10 rimbalzi"]);
        assert_eq!([proof_words(0, 1), proof_words(0, 8), proof_words(1, 8), proof_words(2, 8)], ["1 prova verde", "8 prove verdi", "1 prova su 8 rossa", "2 prove su 8 rosse"]);
    }
}
