//! `tasks-land-release.ts`: the release after a land, shared by the local merge
//! and a pull request GitHub's merge queue merged.

use super::Flow;
use crate::ports::flow::Release;

impl Flow {
    /// True when release mode took the land.
    pub(super) fn release_landed_main(
        &self,
        task_id: &str,
        repo: &str,
        commit: Option<&str>,
    ) -> Result<bool, String> {
        let out = self
            .ports
            .host
            .release_main(repo, commit)
            .unwrap_or_else(|error| {
                self.log(&format!(
                    "[land] release request failed for {task_id}: {error}"
                ));
                Release::Off
            });
        match out {
            Release::Started => self.note(task_id, Some("service"), "Rilascio avviato: main diventa una release immutabile (build, cancello, smoke) e il server passa lì quando è pronta. Una build rotta lascia la release di adesso.")?, // allow-italian: note on the card
            Release::Already => self.note(task_id, Some("service"), "Rilascio: questo main è già nella release in corso o in quella avviata da un'altra card atterrata insieme. Nessun secondo rilascio.")?, // allow-italian: note on the card
            Release::Off => {}
        }
        Ok(out != Release::Off)
    }
}
