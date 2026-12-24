//! `shared/project-links.ts`: what `/api/project-links` says and takes.

use serde::Serialize;

use crate::shared::project_suggest::ProjectSuggestion;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectLinkKind {
    Job,
    Channel,
}

impl ProjectLinkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Job => "job",
            Self::Channel => "channel",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        [Self::Job, Self::Channel].into_iter().find(|k| k.as_str() == value)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLinkRef {
    pub kind: ProjectLinkKind,
    pub id: String,
    pub project_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLinkSubject {
    pub kind: ProjectLinkKind,
    pub id: String,
    pub name: String,
    /// The chat service of a channel («discord»); null for a job.
    pub service: Option<String>,
    pub enabled: bool,
    /// Under a project this job would also run in the project's folder.
    pub moves_run: bool,
    pub suggestion: Option<ProjectSuggestion>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ProjectLinksOutcome {
    pub linked: Vec<ProjectLinkRef>,
    pub skipped: Vec<ProjectLinkRef>,
}
