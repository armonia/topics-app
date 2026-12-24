use crate::api::{Outcome, Request, TasksApi};

pub(crate) fn handle(_api: &TasksApi, _request: &Request) -> Option<Outcome> {
    None
}
