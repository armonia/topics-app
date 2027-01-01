//! The red e2e nightly, as the board reads it. The nightly runs what the merge
//! queue leaves out, so a red there is seen by nobody else. It publishes its
//! outcome to `nightly-red.json` on the `ci-state` branch
//! (`.github/workflows/e2e-nightly.yml`, `scripts/e2e-failed-titles.ts`) and the
//! board keeps ONE card for it: opened by the first red night, told the red files
//! of the following ones, closed by the first green one.

use std::collections::BTreeMap;

use serde::Deserialize;

/// The one title of the one card.
pub const NIGHTLY_CARD_TITLE: &str = "Notturna e2e rossa: riparare";
pub const NIGHTLY_CARD_BAR: &str = "Una notte di e2e-nightly.yml verde su un commit di main che contiene la cura: nessuna prova tolta o saltata, nessun tempo o soglia alzati.";
/// How the comments of a red night and of a green one begin: the newest replaces the one before.
pub const RED_NIGHT: &str = "Notturna e2e, ultima notte";
pub const GREEN_NIGHT: &str = "Notte verde";

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct Red {
    pub file: String,
    #[serde(default)]
    pub line: i64,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Night {
    pub run_id: String,
    /// ISO start of the run: a card closed after it was not measured by this night.
    pub at: String,
    /// `success` or `failure`: a cancelled run writes nothing.
    pub result: String,
    pub reds: Vec<Red>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub sha: String,
}

/// `None` for anything short of a whole outcome.
pub fn parse_night(text: Option<&str>) -> Option<Night> {
    let night: Night = serde_json::from_str(text?).ok()?;
    let whole = !night.run_id.is_empty() && !night.at.is_empty() && matches!(night.result.as_str(), "success" | "failure");
    whole.then_some(night)
}

impl Night {
    pub fn green(&self) -> bool {
        self.result == "success"
    }

    /// Written in everything the board says about this night, so it says it once.
    pub fn marker(&self) -> String {
        format!("(run {})", self.run_id)
    }

    /// One line per red file, with the lines of its red tests.
    fn listing(&self) -> String {
        let mut files: BTreeMap<&str, Vec<i64>> = BTreeMap::new();
        for red in &self.reds {
            files.entry(&red.file).or_default().push(red.line);
        }
        if files.is_empty() {
            return "Il giro è fallito senza nominare un test rosso (installazione, build, un runner perso): è il giro da riparare.".into();
        }
        let rows = files.into_iter().map(|(file, mut lines)| {
            lines.sort_unstable();
            let lines = lines.iter().map(i64::to_string).collect::<Vec<_>>().join(", ");
            format!("- `{file}`: righe {lines}")
        });
        format!("File rossi:\n{}", rows.collect::<Vec<_>>().join("\n"))
    }

    pub fn description(&self) -> String {
        [
            format!("La notturna e2e è rossa sul commit `{}` {}: esegue ciò che la coda di unione lascia fuori, quindi questi rossi non li vede nessun altro.", super::js::cut(&self.sha, 8), self.marker()),
            format!("Run: {}", self.url),
            self.listing(),
            "Le notti seguenti aggiornano l'elenco in un commento. La card si chiude da sola alla prima notte verde.".into(),
        ]
        .join("\n\n")
    }

    pub fn red_note(&self) -> String {
        format!("{RED_NIGHT} {}: {}\n\n{}", self.marker(), self.url, self.listing())
    }

    pub fn green_note(&self) -> String {
        format!("{GREEN_NIGHT} {}: la card si chiude. {}", self.marker(), self.url)
    }

    /// A delivery waits on the card: closing it would leave that work off main unseen.
    pub fn held_note(&self) -> String {
        format!("{GREEN_NIGHT} {}, ma qui c'è una consegna in review: non chiudo la card. {}", self.marker(), self.url)
    }
}
