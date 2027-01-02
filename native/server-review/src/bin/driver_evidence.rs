//! Drives the `evidence` group from `parity/evidence.test.ts`: one JSON call per
//! line on stdin. While it runs, every port is asked back on stdout
//! (`{"port":..,"args":[..]}`), and the test answers with the real Bun function
//! or with its fake; the last line is `{"result":..}` or `{"error":..}`.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_core::{js, Db};
use topics_server_review::evidence::api::*;
use topics_server_review::ports::evidence::*;

static ASKING: Mutex<()> = Mutex::new(());

fn say(line: &Value) {
    let mut out = std::io::stdout().lock();
    // Node's `readline` breaks a line at these two as well.
    let text = js::stringify(line).replace('\u{2028}', "\\u2028").replace('\u{2029}', "\\u2029");
    let _ = writeln!(out, "{text}").and_then(|()| out.flush());
}

fn next_line() -> Option<Value> {
    let line = std::io::stdin().lock().lines().next()?.ok()?;
    serde_json::from_str(&line).ok()
}

fn ask<T: DeserializeOwned>(port: &str, args: Value) -> PortResult<T> {
    let _one = ASKING.lock();
    say(&json!({ "port": port, "args": args }));
    let mut reply = next_line().ok_or("the test went away")?;
    if let Some(error) = reply["error"].as_str() {
        return Err(error.to_owned());
    }
    serde_json::from_value(reply["ok"].take()).map_err(|e| format!("{port}: {e}"))
}

/// For the ports that cannot fail.
fn sure<T: DeserializeOwned>(port: &str, args: Value) -> T {
    ask(port, args).unwrap_or_else(|e| panic!("{port}: {e}"))
}

struct Asked;

impl CommentAuthors for Asked {
    fn agent_author(&self, id: Option<&str>) -> String {
        sure("agentAuthor", json!([id]))
    }
    fn canonical_agent_author(&self, author: Option<&str>) -> Option<String> {
        sure("canonicalAgentAuthor", json!([author]))
    }
    fn unnamed_agent_ids(&self) -> Vec<String> {
        sure("unnamedAgentIds", json!([]))
    }
    fn is_person_speech(&self, kind: Option<&str>, author: Option<&str>, quiet: bool) -> bool {
        sure("isPersonSpeech", json!([{ "kind": kind, "author": author, "quiet": quiet }]))
    }
}

impl MediaPaths for Asked {
    fn is_delivery_sheet(&self, path: &str) -> bool {
        sure("isDeliverySheetPath", json!([path]))
    }
    fn is_auto_captured(&self, path: &str) -> bool {
        sure("isAutoCapturedPreview", json!([path]))
    }
    fn is_previewable(&self, path: &str) -> bool {
        sure("isPreviewablePath", json!([path]))
    }
}

impl AskClasses for Asked {
    fn parse(&self, raw: Option<&str>) -> Option<String> {
        sure("parseAskClass", json!([raw]))
    }
    fn needs_person(&self, class: &str) -> Option<bool> {
        sure("askClassNeedsPerson", json!([class]))
    }
    fn system_class(&self) -> String {
        sure("systemClass", json!([]))
    }
    fn person_classes(&self) -> Vec<String> {
        sure("personClasses", json!([]))
    }
    fn block_asks_person(&self, text: &str) -> Option<bool> {
        sure("blockAsksPerson", json!([text]))
    }
}

impl ModelRunner for Asked {
    fn connected_provider(&self) -> PortResult<Option<String>> {
        ask("connectedProvider", json!([]))
    }
    fn cheap_model(&self, provider: &str) -> Option<String> {
        sure("cheapModel", json!([provider]))
    }
    async fn complete(&self, provider: &str, prompt: &str, options: &CompletionOptions) -> PortResult<Option<String>> {
        ask("complete", json!([provider, prompt, options]))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len() / 2).filter_map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).ok()).collect()
}

/// Pictures cross as width, height and their bytes in hexadecimal.
impl PngCodec for Asked {
    fn decode(&self, bytes: &[u8]) -> PortResult<Raster> {
        let (width, height, data): (u32, u32, String) = ask("decodePng", json!([hex(bytes)]))?;
        Ok(Raster { width, height, data: unhex(&data) })
    }
    fn encode(&self, raster: &Raster) -> PortResult<Vec<u8>> {
        ask::<String>("encodePng", json!([raster.width, raster.height, hex(&raster.data)])).map(|text| unhex(&text))
    }
}

impl TaskCards for Asked {
    fn file_exists(&self, path: &str) -> bool {
        sure("fileExists", json!([path]))
    }
    fn image_shape(&self, path: &str) -> Option<ImageShape> {
        sure("imageShape", json!([path]))
    }
    fn card_max_ratio(&self) -> f64 {
        sure("cardMaxRatio", json!([]))
    }
    fn last_word_of_thread(&self, _db: &Connection, task_id: &str) -> Option<String> {
        sure("lastWordOfThread", json!([task_id]))
    }
    fn review_note(&self, task_id: &str, content: &str) -> PortResult<()> {
        ask("reviewNote", json!([task_id, content]))
    }
    fn duplicate_preview_note(&self, other_title: &str) -> String {
        sure("duplicatePreviewNote", json!([other_title]))
    }
    fn draws_sheets(&self) -> bool {
        sure("drawsSheets", json!([]))
    }
    fn render_sheet(&self, data: &DeliverySheetData) -> PortResult<String> {
        ask("renderDeliverySheet", json!([data]))
    }
    fn write_sheet(&self, task_id: &str, svg: &str) -> PortResult<Option<String>> {
        ask("writeDeliverySheet", json!([task_id, svg]))
    }
    fn set_sheet_preview(&self, task_id: &str, path: &str) -> PortResult<()> {
        ask("setSheetPreview", json!([task_id, path]))
    }
    fn set_promoted_preview(&self, task_id: &str, path: &str) -> PortResult<()> {
        ask("setPromotedPreview", json!([task_id, path]))
    }
}

impl ChatTexts for Asked {
    fn readable_error_text(&self, raw: &str) -> String {
        sure("readableErrorText", json!([raw]))
    }
    fn readable_answers(&self, raw: &str) -> String {
        sure("readableAnswers", json!([raw]))
    }
    fn machine_row_sql(&self) -> String {
        sure("machineRowSql", json!([]))
    }
}

macro_rules! bridge {
    ($name:ident { $($run:tt)* }) => {
        struct $name;
        impl ChannelBridge for $name {
            fn channels_db_path(&self) -> PathBuf {
                sure("channelsDbPath", json!([]))
            }
            fn card_threads(&self, card_id: &str) -> Vec<CardThread> {
                sure("readCardThreads", json!([card_id]))
            }
            async fn link_card_topic(&self, card_id: &str, topic_id: &str) -> PortResult<()> {
                ask("linkCardTopic", json!([card_id, topic_id]))
            }
            $($run)*
        }
    };
}
// The bridge that starts its command for real, and the one the test plays.
bridge!(RealRun {});
bridge!(FakeRun {
    async fn run(&self, argv: &[String]) -> PortResult<Option<i32>> {
        ask("run", json!([argv]))
    }
});

/// Names from the library itself; camera, commits and log from the test.
struct Tools;

impl ProofTools for Tools {
    async fn diff_names(&self, cwd: &Path, base_ref: &str) -> Vec<String> {
        git_diff_names(cwd, base_ref, "HEAD").await
    }
    async fn screenshot(&self, url: &str, out: &Path, width: u32, quality: u8) -> PortResult<bool> {
        ask("screenshot", json!([url, out, { "width": width, "format": "jpeg", "quality": quality }]))
    }
    async fn run_git(&self, cwd: &Path, args: &[String], timeout_ms: u64, identity: bool) -> GitOutcome {
        sure("runGit", json!([cwd, args, { "timeoutMs": timeout_ms, "identity": identity }]))
    }
    fn log(&self, message: &str, error: Option<&str>) {
        sure("log", json!([message, error.is_some()]))
    }
}

impl DeliveryFiles for Asked {
    async fn files(&self, task_id: &str, commit: &str) -> PortResult<Option<Vec<String>>> {
        ask("deliveryFiles", json!([task_id, commit]))
    }
}

impl AdmissionReadings for Asked {
    type Cap = Value;
    fn drain_block(&self) -> PortResult<Option<String>> {
        ask("drainBlock", json!([]))
    }
    fn frozen_count(&self) -> PortResult<f64> {
        ask("frozenCount", json!([]))
    }
    fn floor_verdict(&self) -> PortResult<Option<FloorVerdict>> {
        ask("floorVerdict", json!([]))
    }
    fn global_cap(&self) -> PortResult<Value> {
        ask("globalCap", json!([]))
    }
    fn counts_resources(&self, cap: &Value) -> bool {
        sure("countsResources", json!([cap]))
    }
    fn budget_verdict(&self, cap: &Value) -> PortResult<Option<BudgetVerdict>> {
        ask("budgetVerdict", json!([cap]))
    }
    fn project_paused(&self) -> PortResult<bool> {
        ask("projectPaused", json!([]))
    }
    fn memory_clause(&self, verdict: &AdmissionVerdict, mem: &MemoryUse) -> PortResult<Option<String>> {
        ask("memoryClause", json!([verdict, mem]))
    }
}

struct Args(Value);

impl Args {
    fn text(&self, index: usize) -> Option<&str> {
        self.0[index].as_str()
    }
    fn str(&self, index: usize) -> &str {
        self.text(index).unwrap_or_default()
    }
    fn flag(&self, index: usize) -> bool {
        self.0[index].as_bool().unwrap_or(false)
    }
    fn get<T: DeserializeOwned>(&self, index: usize) -> PortResult<T> {
        serde_json::from_value(self.0[index].clone()).map_err(|e| format!("argument {index}: {e}"))
    }
    /// The first argument, as the path of a database.
    fn db(&self) -> PortResult<Connection> {
        Connection::open(self.str(0)).map_err(|e| e.to_string())
    }
    fn raster(&self, index: usize) -> PortResult<Raster> {
        let (width, height, data): (u32, u32, String) = self.get(index)?;
        Ok(Raster { width, height, data: unhex(&data) })
    }
    /// An environment given as an object.
    fn variable(&self, index: usize, name: &str) -> Option<String> {
        self.0[index][name].as_str().map(str::to_owned)
    }
}

/// What lives as long as the server does.
struct Kept {
    previews: SharedPreviews<Asked, Asked>,
    topics: HashMap<String, TopicPreviews<Asked>>,
}

async fn call(kept: &mut Kept, name: &str, args: &Args) -> PortResult<Value> {
    Ok(match name {
        "constants" => json!([TECHNICAL_ASK_NOTE, MAX_TECHNICAL_BOUNCES, PROOF_WIDTHS, ZONE_OUTSIDE_THRESHOLD]),
        "holdsOwnEvidence" => json!(holds_own_evidence(&Asked, args.text(0), args.flag(1), preview_file_exists)),
        "isDurablePreviewEvidence" => json!(is_durable_preview_evidence(&Asked, args.text(0), preview_file_exists)),

        "asksSightOk" => json!(asks_sight_ok(args.text(0))),
        "isSightOkYes" => json!(is_sight_ok_yes(args.text(0))),
        "carriesAgentCredential" => json!(carries_agent_credential(|name| args.0[0][name].as_str())),
        "briefAsksSightOk" => json!(brief_asks_sight_ok(args.str(0))),
        "needsSightOk" => json!(needs_sight_ok(args.str(0), args.get::<Option<Vec<String>>>(1)?.as_deref())),
        "hasSightOk" => json!(has_sight_ok(&Asked, args.text(0), &args.get::<Vec<VisualOkComment>>(1)?, &args.get::<Vec<String>>(2)?)),
        "approversFrom" => json!(approvers_from(args.text(0))),
        "nonVisualEvidenceOf" => json!(non_visual_evidence_of(args.text(0))),
        "delegatedSightOfCard" => json!(delegated_sight_of_card(&Asked, &args.get(0)?).ok()),
        "sightOkHoldOf" => {
            let card: Option<HoldCard> = args.get(0)?;
            let trace = |found: &DelegatedSightOk| ask::<()>("trace", json!([found]));
            let delegation = args.get::<Option<bool>>(3)?.map(|enabled| Delegation { enabled, trace: Some(&trace) });
            json!(sight_ok_hold_of(&Asked, card.as_ref(), args.str(1), args.flag(2).then_some(&Asked), &[], delegation).await)
        }

        "buildClassifyPrompt" => json!(build_classify_prompt(args.str(0))),
        "parseOwner" => json!(parse_owner(args.str(0))),
        "classifyAsk" => json!(classify_ask(&Asked, &Asked, args.str(0), args.text(1)).await),
        "technicalAskNote" => json!(technical_ask_note(args.str(0))),
        "askIsAgentsOwn" => json!(ask_is_agents_own(args.text(0), args.text(1))),
        "openQuestionOf" => json!(open_question_of(&Asked, args.text(0), args.text(1))),

        "askLocalFilesVerdict" => {
            let with = LocalFilesModel { provider: args.str(2), model: args.str(3), effort: args.text(4) };
            json!(ask_local_files_verdict(&Asked, args.str(0), args.text(1), with).await)
        }
        "buildDispatchAdmissionPreview" => json!(build_dispatch_admission_preview(&Asked)),

        "readReviewThreadConfig" => json!(read_review_thread_config(|name| args.variable(0, name))),
        "openReviewThread" => {
            let (card, config) = (args.get(1)?, read_review_thread_config(|name| args.variable(2, name)));
            let db = Db::new(Some(args.str(0).into()), []);
            json!(if args.flag(3) {
                open_review_thread(&db, &Asked, &RealRun, &card, &config).await?
            } else {
                open_review_thread(&db, &Asked, &FakeRun, &card, &config).await?
            })
        }

        "rejectedPaths" => json!(rejected_paths(args.text(0))),
        "previewOf" => json!(kept.previews.preview_of(args.str(0))),
        "previewImagesFor" => json!(kept.previews.preview_images_for(&args.db()?, &args.get::<Vec<String>>(1)?)),
        "duplicatePreviewOf" => json!(kept.previews.duplicate_preview_of(&args.db()?, args.str(1), args.str(2))),
        "noteDuplicatePreview" => json!(kept.previews.note_duplicate_preview(&args.db()?, args.str(1), args.str(2))),
        "ensureDeliverySheet" => json!(kept.previews.ensure_delivery_sheet(&args.db()?, args.str(1))),
        "promoteReviewPreview" => json!(kept.previews.promote_review_preview(&args.db()?, args.str(1))),

        "topicPreviewText" => json!(topic_preview_text(&Asked, args.str(0))),
        "topicPreviewsPayload" => {
            let previews = kept.topics.entry(args.str(0).to_owned()).or_insert_with(|| TopicPreviews::new(args.str(0).into(), Asked));
            json!(*previews.payload(args.flag(1)).await?)
        }
        // Three windows asking together: the test counts how many builds they cost.
        "topicPreviewsTogether" => {
            let previews = TopicPreviews::new(args.str(0).into(), Asked);
            let (a, b, c) = tokio::join!(previews.payload(false), previews.payload(false), previews.payload(false));
            json!([*a?, *b?, *c?])
        }

        "parseZone" => json!(parse_zone(args.get::<Vec<String>>(0)?.iter().map(String::as_str))),
        "pickBeforeAfter" => json!(pick_before_after(&args.get::<Vec<String>>(0)?).map(|(before, after)| json!({ "before": before, "after": after }))),
        "compareOutsideZone" => {
            let rects: Vec<[f64; 4]> = args.get(2)?;
            let rects: Vec<ZoneRect> = rects.iter().map(|[x, y, w, h]| ZoneRect { x: *x, y: *y, w: *w, h: *h }).collect();
            let result = compare_outside_zone(&args.raster(0)?, &args.raster(1)?, &rects, args.get(3)?);
            json!({
                "red": result.red, "outsideRatio": result.outside_ratio, "changedOutside": result.changed_outside,
                "sizeMismatch": result.size_mismatch, "map": result.map.map(|m| hex(&m.data)),
            })
        }
        "readThreadMedia" => json!(read_thread_media(&args.db()?, args.str(1)).map_err(|e| e.to_string())?),
        "runZoneCheck" => json!(run_zone_check(&Asked, &read_thread_media(&args.db()?, args.str(1)).map_err(|e| e.to_string())?)),

        "gitDiffNames" => json!(git_diff_names(args.str(0).as_ref(), args.str(1), args.text(2).unwrap_or("HEAD")).await),
        "proofDirFor" => json!(proof_dir_for(&args.get::<Vec<String>>(0)?, args.str(1))),
        "proofBaseRef" => json!(proof_base_ref(args.text(0))),
        "hasTouchedUiFiles" => json!(has_touched_ui_files(&Tools, args.str(0).as_ref(), args.str(1)).await?),
        "writeVisualProof" => json!(write_visual_proof(&Tools, &args.get(0)?).await?),
        other => return Err(format!("no call named {other}")),
    })
}

fn main() -> std::io::Result<()> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        let mut kept = Kept { previews: SharedPreviews::new(Asked, Asked, 240), topics: HashMap::new() };
        while let Some(mut line) = next_line() {
            let args = Args(line["args"].take());
            say(&match call(&mut kept, line["call"].as_str().unwrap_or_default(), &args).await {
                Ok(result) => json!({ "result": result }),
                Err(error) => json!({ "error": error }),
            });
        }
    });
    Ok(())
}
