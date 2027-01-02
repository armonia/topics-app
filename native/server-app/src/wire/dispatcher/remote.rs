//! `server_dispatcher::RemoteNodePorts` in the server without Bun: the paired
//! computers and Claude's cloud, reached through the crates that already talk
//! to them. One file per concern under `remote/`; this one only routes.

use std::sync::Arc;

use serde_json::Value;
use topics_server_dispatcher::ports::{PortFuture, PortResult};
use topics_server_dispatcher::ports_remote::{NodeResult, RemoteNodePorts};

use crate::App;

pub(super) mod delivery;
pub(super) mod failure;
mod launch;
pub(super) mod machines;

/// The checkout of a board's project on this machine.
pub(super) fn project_path(app: &crate::App, project_id: &str) -> Option<String> {
    machines::project_path(app, project_id)
}
mod report;
#[cfg(test)]
mod e2e_tests;
#[cfg(test)]
mod cloud_pictures_tests;

#[derive(Clone)]
pub(super) struct RemoteNodes {
    pub app: Arc<App>,
}

impl RemoteNodePorts for RemoteNodes {
    fn base_url_of(&self, machine_id: &str) -> Option<String> {
        launch::base_url_of(self, machine_id)
    }
    fn token_of(&self, machine_id: &str) -> Option<String> {
        launch::token_of(self, machine_id)
    }
    fn delegated_token_of(&self, machine_id: &str, capability_id: &str) -> Option<String> {
        launch::delegated_token_of(self, machine_id, capability_id)
    }
    fn name_of(&self, machine_id: &str) -> Option<String> {
        launch::name_of(self, machine_id)
    }
    fn local_machine_id(&self) -> Option<String> {
        launch::local_machine_id(self)
    }
    fn project_path_of(&self, project_id: &str) -> Option<String> {
        launch::project_path_of(self, project_id)
    }
    fn skips_git_identity(&self, base_url: &str) -> bool {
        launch::skips_git_identity(self, base_url)
    }
    fn cloud_pace_hold(&self, task: &Value, base_url: &str) -> Option<String> {
        launch::cloud_pace_hold(self, task, base_url)
    }
    fn cloud_pace_release_ms(&self) -> i64 {
        launch::cloud_pace_release_ms(self)
    }
    fn origin_url_of(&self, project_id: &str) -> PortFuture<PortResult<Option<String>>> {
        launch::origin_url_of(self, project_id)
    }
    fn has_git_identity(&self) -> bool {
        launch::has_git_identity(self)
    }
    fn git_identity_of(&self, project_id: &str) -> PortFuture<PortResult<Option<Value>>> {
        launch::git_identity_of(self, project_id)
    }
    fn ensure_branch_on_origin(&self, project_id: &str, branch: &str) -> Option<PortFuture<PortResult<Value>>> {
        launch::ensure_branch_on_origin(self, project_id, branch)
    }
    fn create_run_with_bundle(&self, input: &Value, project_id: &str, branch: &str) -> Option<PortFuture<NodeResult<Option<Value>>>> {
        launch::create_run_with_bundle(self, input, project_id, branch)
    }
    fn create_run(&self, input: &Value) -> PortFuture<NodeResult<Value>> {
        launch::create_run(self, input)
    }
    fn run_node_hook(&self, machine_id: &str, payload: &Value) -> PortFuture<PortResult<Value>> {
        launch::run_node_hook(self, machine_id, payload)
    }
    fn assert_run_body_fits(&self, body: &Value) -> NodeResult<()> {
        launch::assert_run_body_fits(self, body)
    }
    fn last_round_at(&self, comments: &[Value]) -> Option<String> {
        launch::last_round_at(comments)
    }
    fn node_run_description(&self, project_id: &str, description: &Value, comments: &Value, bar: &Value) -> String {
        launch::node_run_description(self, project_id, description, comments, bar)
    }
    fn carried_branch(&self, task: &Value, skip: &[String]) -> Option<String> {
        launch::carried_branch(self, task, skip)
    }
    fn read_run(&self, input: &Value) -> PortFuture<NodeResult<Value>> {
        report::read_run(self, input)
    }
    fn has_fetch_media(&self) -> bool {
        report::has_fetch_media(self)
    }
    fn fetch_media(&self, input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
        report::fetch_media(self, input)
    }
    fn observe_run(&self, watch: &Value, report: &Value, now_ms: i64, launched_at: Option<i64>) -> Value {
        report::observe_run(self, watch, report, now_ms, launched_at)
    }
    fn has_late_person_comment(&self, comments: &[Value], briefed_at: &str) -> bool {
        report::has_late_person_comment(self, comments, briefed_at)
    }
    fn is_person_speech(&self, comment: &Value) -> bool {
        report::is_person_speech(self, comment)
    }
    fn is_thread_speech(&self, comment: &Value) -> bool {
        report::is_thread_speech(self, comment)
    }
    fn fetch_bundle(&self, input: &Value) -> PortFuture<NodeResult<Option<Vec<u8>>>> {
        delivery::fetch_bundle(self, input)
    }
    fn plant_branch(&self, input: &Value, bundle: Option<Vec<u8>>) -> PortFuture<PortResult<Value>> {
        delivery::plant_branch(self, input, bundle)
    }
    fn declares_deliver_hook(&self) -> bool {
        delivery::declares_deliver_hook(self)
    }
    fn run_deliver_hook(&self, payload: &Value) -> PortFuture<PortResult<Value>> {
        delivery::run_deliver_hook(self, payload)
    }
    fn node_pre_review_bounces(&self, comments: &[Value]) -> i64 {
        delivery::node_pre_review_bounces(self, comments)
    }
    fn pictureless_rounds(&self, comments: &[Value]) -> i64 {
        delivery::pictureless_rounds(&self.app, comments)
    }
    fn node_pre_review_red_message(&self, round: i64, red: &str) -> String {
        delivery::node_pre_review_red_message(self, round, red)
    }
    fn node_pre_review_exhausted_reason(&self, name: &str, red: &str) -> String {
        delivery::node_pre_review_exhausted_reason(self, name, red)
    }
    fn cancel_run(&self, input: &Value) -> PortFuture<NodeResult<()>> {
        failure::cancel_run(self, input)
    }
    fn mirroring_nodes(&self) -> Vec<String> {
        machines::mirroring_nodes(&self.app)
    }
    fn open_runs(&self, input: &Value) -> PortFuture<NodeResult<Vec<Value>>> {
        report::open_runs(self, input)
    }
    fn answer_run(&self, input: &Value) -> PortFuture<NodeResult<String>> {
        failure::answer_run(self, input)
    }
    fn block_cloud_account(&self, account: &str, why: &str, until_ms: i64) -> PortResult<bool> {
        failure::block_cloud_account(self, account, why, until_ms)
    }
    fn breaker_open_until(&self, which: &str, machine_id: &str) -> Option<i64> {
        failure::breaker_open_until(self, which, machine_id)
    }
    fn breaker_alive(&self, which: &str, machine_id: &str) -> bool {
        failure::breaker_alive(self, which, machine_id)
    }
    fn breaker_failure(&self, which: &str, machine_id: &str) {
        failure::breaker_failure(self, which, machine_id)
    }
    fn breaker_success(&self, which: &str, machine_id: &str) {
        failure::breaker_success(self, which, machine_id)
    }
    fn parse_cloud_weekly_limit(&self, text: &str) -> Option<Value> {
        failure::parse_cloud_weekly_limit(self, text)
    }
    fn set_provider_hold(&self, input: &Value) -> PortResult<()> {
        failure::set_provider_hold(self, input)
    }
    fn is_model_unavailable(&self, why: &str) -> bool {
        failure::is_model_unavailable(self, why)
    }
    fn hour_label(&self, ms: i64) -> String {
        failure::hour_label(self, ms)
    }
}
