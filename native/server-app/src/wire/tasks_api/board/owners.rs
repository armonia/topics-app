//! Who does each step of a card (`services/step-owners.ts`): the stored side of
//! the owner routes.

use serde_json::{json, Value};
use topics_server_core::step_owners;
use topics_server_tasks::side::cards::step_owners::{self as choices, Signature};
use topics_server_tasks_api::Answer;

use super::{arg, first, read, write, Env};

pub(super) fn call(env: &Env, name: &str, args: &[Value]) -> Option<Answer> {
    let method = name.strip_prefix("owners_")?;
    let id = first(args).to_string();
    let words = |i: usize| arg(args, i).as_str().map(str::to_string);
    Some(match method {
        "board_choices" => read(env, |db| choices::board_choices(db, &id)).map(Value::Object),
        "set_board_choice" => {
            let (step, owner) = (words(1).unwrap_or_default(), words(2));
            write(env, move |db| choices::set_board_choice(db, &id, &step, owner.as_deref())).map(|()| Value::Null)
        }
        "card_choice" => {
            let step = words(1).unwrap_or_default();
            read(env, |db| choices::card_choice(db, &id, &step)).map(|owner| json!(owner))
        }
        "work_of" => {
            let auto_merge = arg(args, 1) == &json!(true);
            read(env, |db| step_owners::card_owners(db, &id, auto_merge)).map(|owners| json!(owners.work))
        }
        "set_card_choice" => {
            let input = arg(args, 0).clone();
            write(env, move |db| {
                let text = |key: &str| input[key].as_str();
                let who = Signature { actor: text("actor").unwrap_or("user"), quote: text("quote") };
                choices::set_card_choice(db, text("cardId").unwrap_or(""), text("step").unwrap_or(""), text("owner"), who)
            })
            .map(|()| Value::Null)
        }
        "take" => {
            let (actor, quote) = (words(1).unwrap_or_default(), words(2));
            write(env, move |db| choices::take_card(db, &id, Signature { actor: &actor, quote: quote.as_deref() })).map(|taken| json!(taken))
        }
        "held_since" => read(env, |db| choices::held_since(db, &id)).map(|at| json!(at)),
        "give_back" => {
            let actor = words(1).unwrap_or_default();
            write(env, move |db| choices::give_card_back(db, &id, Signature { actor: &actor, quote: None })).map(|given| json!(given))
        }
        "review_ok" => {
            let commit = words(1).unwrap_or_default();
            write(env, move |db| choices::set_review_ok(db, &id, &commit)).map(|()| Value::Null)
        }
        _ => return None,
    })
}
