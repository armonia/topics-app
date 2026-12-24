//! What happens to a call from outside (`call.ts`): Gemini and its tools,
//! whisper, the brain, the channel, the end.

use super::{Answer, Call, CallPort, Handoff, Heard, Line, Question, Quick};
use crate::brain::{self, Thought};
use crate::gemini::{Cmd, GeminiEvent, ASK_TOOL};
use crate::js;
use crate::natural::{clamp_speed, echo_of, heard_wrong};
use crate::prompts::{asks_to_leave, names_assistant, repeated_question, LastThought};
use crate::rules::*;
use crate::whisper::WhisperResult;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

impl<P: CallPort> Call<P> {
    // ─── Gemini ───────────────────────────────────────────────────────────

    /// Handles the next event put back into the loop (deferred actions, the
    /// anchored ask); false when there is none. The host calls it until false
    /// after each batch of events and after each tick.
    pub fn run_reinjected(&mut self) -> bool {
        match self.reinjected.pop_front() {
            Some(e) => {
                self.on_gemini(e);
                true
            }
            None => false,
        }
    }

    /// An event of the main session.
    pub fn on_gemini(&mut self, e: GeminiEvent) {
        if self.ended {
            return;
        }
        self.last_gemini = self.now();
        if self.cfg.debug {
            let ev = match &e {
                GeminiEvent::Audio(pcm) => format!("Audio({})", pcm.len()),
                other => js::slice_units(&js::stringify(&other.to_json()), 80).to_string(),
            };
            self.log("dbg_gemini", json!({ "ev": ev, "gen": self.generating, "drop": self.drop_rest, "mouth": self.mouth_live }));
        }
        match e {
            GeminiEvent::Gone { why } => self.finish(format!("gemini: {why}"), true),
            GeminiEvent::Ready { resumed } => self.on_ready(resumed),
            GeminiEvent::Audio(pcm) => self.on_voice(&pcm),
            GeminiEvent::Interrupted => {
                self.ear_wait = None;
                let n = self.play.clear();
                self.stretch.reset();
                self.pending_frame = None;
                self.name_wait = None;
                self.generating = false;
                self.drop_rest = false;
                self.anchored = false;
                self.log("interrotto_da_gemini", json!({ "ms_non_detti": n / 16 }));
            }
            // the answer has all arrived: the assistant is free again without waiting for the turn end
            GeminiEvent::GenerationDone => {
                let tail = self.stretch.flush();
                if !self.drop_rest && !tail.is_empty() {
                    if let Some((_, audio)) = self.name_wait.as_mut() {
                        audio.push(tail);
                    } else if let Some((_, audio)) = self.ear_wait.as_mut() {
                        audio.push(tail);
                    } else {
                        self.play.push(&tail);
                    }
                }
                self.play.turn_done = true;
                self.generating = false;
            }
            GeminiEvent::TurnComplete => self.on_turn_complete(),
            GeminiEvent::ToolCall { id, name, args } => self.on_tool(id, name, args),
            GeminiEvent::Heard(text) => {
                self.heard += &text;
                let now = self.now();
                let open = self.addressed_until.is_some_and(|until| now < until);
                let name = &self.spec.persona.assistant;
                if (!self.spec.group || names_assistant(&self.heard, name) || open) && asks_to_leave(&self.heard) && !self.leave {
                    self.leave = true;
                    self.hangup_asked.get_or_insert(now);
                    self.log("esce_su_richiesta", json!({ "sentito": js::trim(&self.heard) }));
                }
                if self.spec.group && names_assistant(&self.heard, &self.spec.persona.assistant) {
                    self.named = true;
                    self.addressed_until = Some(now + FOLLOW_UP);
                    if let Some((_, audio)) = self.name_wait.take() {
                        self.play.push(&audio.concat());
                    }
                }
            }
            GeminiEvent::Said(text) => {
                self.raw_said += &text;
                self.said = spoken_text(&self.raw_said);
                if !self.text_turn {
                    self.anchor();
                }
                self.try_hint();
            }
            GeminiEvent::Usage(usage) => self.out.usage.add(&usage),
        }
    }

    fn on_ready(&mut self, resumed: bool) {
        self.log("gemini_pronto", json!({ "ripresa": resumed }));
        // a resumption right after a result was handed over: that turn is gone, so it goes again
        if resumed {
            if let Some(result) = self.result_in_flight.take() {
                let now = self.now();
                self.replies.push_front(result);
                self.reply_at.push_front(now);
                self.reply_since = Some(now);
                self.generating = false;
                self.drop_rest = false;
                self.log("risultato_riconsegnato", json!({}));
            }
        }
        if !self.opened && (self.answered_at.is_some() || !self.speaks_first) {
            self.opened = true;
            self.text_turn = true;
            self.send_text(self.open_text.clone());
            if self.speaks_first {
                self.released = true;
                self.vad.close_gate();
            }
        }
    }

    fn on_voice(&mut self, voice: &[i16]) {
        if self.drop_rest {
            return;
        }
        if self.mouth_live {
            self.mouth_live = false;
            self.mouth_wait = None;
            self.mouth_stretch.reset();
        }
        if !self.generating {
            self.generating = true;
            self.play_named = false;
            if js::trim(&self.said).is_empty() {
                self.answer_ms = 0.0;
            }
            if let Some(spoke) = self.spoke_at {
                if spoke > self.answer_done_at {
                    let latency = ms(self.now() - spoke);
                    self.log("latenza", json!({ "ms": js::num(latency) }));
                }
            }
            self.spoke_at = None;
        }
        if !self.play.is_playing() {
            self.barged = false;
        }
        self.end_at = None;
        self.await_answer = None;
        self.filler_armed = true;
        self.anchor();
        let resampled = self.rs.push(voice);
        let pcm = self.stretch.push(&resampled);
        self.answer_ms += pcm.len() as f64 / 16.0;
        let now = self.now();
        let open = !self.spec.group || self.text_turn || self.addressed_until.is_some_and(|until| now < until);
        let pending = self.cfg.whisper
            && !self.spec.group
            && !self.text_turn
            && self.answer_seq > 0
            && self.wtext.as_ref().is_none_or(|w| w.0 < self.answer_seq);
        if let Some((_, audio)) = self.name_wait.as_mut() {
            audio.push(pcm);
        } else if !open {
            self.name_wait = Some((now, vec![pcm]));
        } else if let Some((_, audio)) = self.ear_wait.as_mut() {
            audio.push(pcm);
        } else if pending && self.ear_checked != self.answer_seq {
            self.ear_checked = self.answer_seq;
            self.ear_wait = Some((now, vec![pcm]));
        } else {
            self.ear_checked = self.answer_seq;
            self.play.push(&pcm);
        }
    }

    fn on_turn_complete(&mut self) {
        // the tail of the slowed or sped up answer goes out before the end of the turn
        let tail = self.stretch.flush();
        if !self.drop_rest && !tail.is_empty() {
            match self.name_wait.as_mut() {
                Some((_, audio)) => audio.push(tail),
                None => self.play.push(&tail),
            }
        }
        self.play_named = self.named || self.text_turn;
        self.named = false;
        self.play.turn_done = true;
        self.hangup_when_said |= self.hangup_asked.is_some();
        self.generating = false;
        self.answer_done_at = self.now();
        self.drop_rest = false;
        self.text_turn = false;
        self.out.turns += 1;
        let said = js::trim(&self.said).to_string();
        let heard = js::trim(&self.heard).to_string();
        let name = self.spec.persona.assistant.clone();
        if !said.is_empty() {
            // the result reached the caller's ears: the brain may treat it as told
            if self.result_in_flight.is_some() && self.brain_on {
                self.dialog.push(&format!("[Risultato appena detto a voce da {name}]"), "riferito al chiamante");
            }
            self.result_in_flight = None;
        }
        self.answer_due = None;
        if !heard.is_empty() || !said.is_empty() {
            self.log("turno", json!({ "sentito": heard, "detto": said }));
        }
        if !heard.is_empty() {
            self.out.heard += &format!("{heard} ");
            if self.brain_on {
                let text = self.wtext.as_ref().filter(|w| w.0 == self.answer_seq).map_or(heard.as_str(), |w| w.1.as_str());
                self.dialog.push(&self.spec.persona.name, text);
            }
        }
        if self.brain_on {
            self.dialog.push(&name, self.said_heard.as_deref().unwrap_or(&self.said));
        }
        if let Some(part) = self.said_heard.take() {
            self.log("sentito_in_parte", json!({ "detto": part }));
        }
        self.answer_ms = 0.0;
        self.prev_heard = std::mem::take(&mut self.heard);
        self.prev_said = std::mem::take(&mut self.said);
        self.raw_said.clear();
        self.anchored = false;
    }

    fn tool_response(&mut self, id: &str, name: &str, result: String) {
        if !self.ended {
            self.send(Cmd::ToolResponse { id: id.into(), name: name.into(), result });
        }
    }

    fn on_tool(&mut self, id: String, name: String, args: Map<String, Value>) {
        let ask = name == ASK_TOOL;
        // the question arrives before Gemini's audio: the phrase it answers is fixed here
        if ask && self.brain_on && !self.anchored && !self.text_turn {
            self.anchor();
            self.reinjected.push_back(GeminiEvent::ToolCall { id, name, args });
            return;
        }
        if ["affida_a_jarvis", ASK_TOOL, "velocita", "chiudi_chiamata"].contains(&name.as_str())
            && !self.text_turn
            && !self.leave
            && self.cfg.whisper
            && !self.spec.group
            && !self.deferred_ids.contains(&id)
            && self.answer_seq > 0
            && self.wtext.as_ref().is_none_or(|w| w.0 < self.answer_seq)
        {
            self.log("azione_in_attesa", json!({ "strumento": name }));
            self.deferred_ids.insert(id.clone());
            let now = self.now();
            self.deferred.push((now, GeminiEvent::ToolCall { id, name, args }));
            return;
        }
        let text_arg = |k: &str| args.get(k).and_then(Value::as_str).map(|s| js::trim(s).to_string()).unwrap_or_default();
        // the phrase goes to the brain as whisper heard it
        if ask && self.brain_on {
            let fallback = text_arg("frase");
            let phrase = match self.wtext.as_ref().filter(|w| w.0 == self.answer_seq) {
                Some(w) => w.1.clone(),
                None if !fallback.is_empty() => fallback.clone(),
                None => js::trim(&self.heard).to_string(),
            };
            if let Some(old) = self.asking.take() {
                self.log("pensiero_superato", json!({}));
                self.send(Cmd::ToolResponse { id: old.id, name: name.clone(), result: "Superata da una sua frase nuova: non dire niente.".into() });
            }
            // the same phrase asked right after the answer: the answer already thought
            let now = self.now();
            if let Some(result) = repeated_question(self.last_thought.as_ref(), &phrase, now, &self.spec.persona.assistant) {
                self.log("domanda_doppia", json!({ "frase": phrase }));
                self.send(Cmd::ToolResponse { id, name, result });
                return;
            }
            self.log("chiesto", json!({ "frase": phrase, "sentito": js::trim(&self.heard) }));
            let heard = if js::trim(&self.heard).is_empty() { fallback } else { self.heard.clone() };
            self.ask(id, phrase, &heard);
            return;
        }
        let now = self.now();
        let for_assistant = !self.spec.group || self.text_turn || self.addressed_until.is_some_and(|until| now < until);
        // in a group a phrase said among them is not a task for the assistant
        if (name == "affida_a_jarvis" || name == "chiudi_chiamata") && (!for_assistant || (self.drop_rest && self.spec.group)) {
            self.log("strumento_ignorato", json!({ "strumento": name, "sentito": js::trim(&self.heard) }));
            return self.tool_response(&id, &name, "Non era rivolto a te: non fare niente e non dire niente.".into());
        }
        // an action on a misheard phrase stops; also one that waited for whisper and was just corrected
        let corrected_now = self.deferred_ids.contains(&id) && self.hinted == self.answer_seq;
        if ["affida_a_jarvis", "velocita", "chiudi_chiamata"].contains(&name.as_str())
            && (!self.text_turn || corrected_now)
            && !self.leave
            && !js::trim(&self.heard).is_empty()
        {
            if let Some(w) = self.wtext.as_ref().filter(|w| w.0 == self.answer_seq && heard_wrong(&self.heard, &w.1)).map(|w| w.1.clone()) {
                self.hinted = self.answer_seq;
                self.log("azione_fermata", json!({ "strumento": name, "gemini": js::trim(&self.heard), "whisper": w }));
                return self.tool_response(&id, &name, format!("Fermo: hai capito male. Ha detto: «{w}». Non fare l'azione che avevi capito: rispondi a questa frase."));
            }
        }
        if name == "affida_a_jarvis" {
            let task = text_arg("compito");
            self.out.handoffs += 1;
            return self.hand_off(task.clone(), Handoff::Tool { id, name, task });
        }
        // the close arrives with an answer they have just interrupted: what they are saying counts
        if name == "chiudi_chiamata" && self.drop_rest && !self.leave {
            self.log("chiusura_ignorata", json!({}));
            return self.tool_response(&id, &name, "Non chiudere: ti ha interrotto mentre rispondevi. Ascolta cosa dice e rispondigli.".into());
        }
        if name == "chiudi_chiamata" {
            self.hangup_asked.get_or_insert(now);
            let report = text_arg("esito");
            if !report.is_empty() {
                self.out.report = Some(js::take_chars(&report, 1000).to_string());
            }
            let report = self.out.report.clone();
            self.log("chiude_jarvis", json!({ "esito": report }));
            return self.tool_response(&id, &name, "Ok, la chiamata si chiude appena hai finito di parlare.".into());
        }
        if name == "velocita" {
            let v = clamp_speed(args.get("valore").and_then(Value::as_f64).unwrap_or(1.0));
            self.stretch.rate = v;
            self.mouth_stretch.rate = v;
            self.out.speed = v;
            self.log("velocita", json!({ "valore": js::num(v) }));
            return self.tool_response(&id, &name, format!("Velocità {}, già attiva e salvata per le prossime chiamate. Conferma in due parole.", js::to_fixed2(v)));
        }
        let result = format!("strumento sconosciuto: {name}");
        self.tool_response(&id, &name, result);
    }

    // ─── jobs handed off ──────────────────────────────────────────────────

    fn hand_off(&mut self, task: String, kind: Handoff) {
        let job = self.jobs.id();
        self.jobs.handoff.insert(job, kind);
        self.port.handoff(job, task);
    }

    /// The bookkeeping of a job that left.
    fn job_left(&mut self, task: &str) {
        self.waiting_jobs += 1;
        self.log("affidato", json!({ "compito": task }));
        self.job_task = task.to_string();
        self.job_at = self.now();
        self.step_line = None;
        self.said_steps.clear();
    }

    /// `Err` = it did not leave, with why.
    pub fn handoff_done(&mut self, job: u64, result: Result<(), String>) {
        let Some(kind) = self.jobs.handoff.remove(&job) else { return };
        // a call already over only forgets it
        if self.ended {
            return;
        }
        match kind {
            Handoff::Tool { id, name, task } => match result {
                Ok(()) => {
                    self.job_left(&task);
                    let answer = format!("Passato a {}, il risultato arriva più tardi. Se hai già detto che ci guardi non aggiungere altro, sennò dillo in tre parole.", self.spec.persona.assistant);
                    self.tool_response(&id, &name, answer);
                }
                Err(why) => {
                    self.log("affido_fallito", json!({ "compito": task, "errore": why }));
                    self.tool_response(&id, &name, format!("Non è partito ({why}). Dillo in breve."));
                }
            },
            Handoff::Thought { task, answer } => {
                match result {
                    Ok(()) => self.job_left(&task),
                    Err(why) => self.log("affido_fallito", json!({ "compito": task, "errore": why })),
                }
                self.answer(answer);
            }
            Handoff::Fallback { id, task, reply } => {
                if result.is_ok() {
                    self.job_left(&task);
                }
                self.tool_response(&id, ASK_TOOL, reply);
            }
        }
    }

    // ─── whisper ──────────────────────────────────────────────────────────

    pub fn whisper_done(&mut self, job: u64, result: WhisperResult) {
        let Some(kind) = self.jobs.whisper.remove(&job) else { return };
        match kind {
            // empty = no words, "\0" = whisper did not answer: they arrive anyway, for the log
            Heard::Phrase(seq) => {
                let text = match result {
                    WhisperResult::Words(t) => t.unwrap_or_default(),
                    WhisperResult::Failed => "\0".into(),
                };
                self.on_whisper(seq, &text);
            }
            Heard::Final(seq) => {
                if let WhisperResult::Words(Some(t)) = result {
                    if !t.is_empty() {
                        self.on_whisper(seq, &t);
                    }
                }
            }
            Heard::Check(seq) => self.on_check(seq, result),
            Heard::Late { frames, in_greeting, asked } => {
                let t = match result {
                    WhisperResult::Words(t) => Some(t.unwrap_or_default()),
                    WhisperResult::Failed => None,
                };
                self.late_heard(frames, in_greeting, asked, t);
            }
        }
        if let Some((_, _, waiting)) = self.ending.as_mut() {
            waiting.remove(&job);
            if waiting.is_empty() {
                self.collected();
            }
        }
    }

    fn on_check(&mut self, seq: u64, w: WhisperResult) {
        if self.ended || self.check.map(|c| c.0) != Some(seq) {
            return;
        }
        let WhisperResult::Words(text) = w else { return self.cut("interrotto") };
        if let Some(t) = &text {
            let names = [self.spec.persona.name.as_str(), self.spec.persona.assistant.as_str()];
            // "Hello?" over the greeting goes unanswered; "mh", "ok" mean they are listening
            let ignored = if !self.greeted && only_greeting(t, &names) {
                Some("saluto_sopra")
            } else if self.greeted && only_listening(t) {
                Some("solo_ascolto")
            } else {
                None
            };
            if let Some(event) = ignored {
                self.check = None;
                self.paused = false;
                self.held.clear();
                return self.log(event, json!({ "whisper": t }));
            }
            if !echo_of(&self.said, t) && !echo_of(&self.prev_said, t) {
                self.log("voce_confermata", json!({ "whisper": t }));
                return self.cut("interrotto");
            }
        }
        self.check = None;
        self.paused = false;
        self.held.clear();
        self.music_until = Some(self.now() + MUSIC_HOLD);
        self.log("non_era_voce", json!({ "whisper": text }));
    }

    fn on_whisper(&mut self, seq: u64, w: &str) {
        if self.collecting {
            if !w.is_empty() && w != "\0" {
                self.whispered.push((seq, w.into()));
            }
            return;
        }
        if self.ended {
            return;
        }
        // whisper down says nothing about the line: better a voice assumed than a goodbye over it
        if !w.is_empty() {
            self.present();
        }
        if w.is_empty() || w == "\0" {
            if w.is_empty() {
                self.empty_seq = Some(seq);
            }
            return self.log("whisper_vuoto", json!({ "frase": seq, "errore": !w.is_empty() }));
        }
        if js::words(w).len() >= 2 {
            self.utt_voice = self.utt_voice.max(seq);
        }
        self.log("whisper", json!({ "frase": seq, "risposta_a": self.answer_seq, "testo": w, "detto": js::trim(&self.said), "sentito": js::trim(&self.heard) }));
        // the same piece heard twice (early and at the end): the last one counts
        if self.whispered.last().is_some_and(|l| l.0 == seq) {
            self.whispered.pop();
        }
        self.whispered.push((seq, w.into()));
        let again = self
            .asking
            .as_ref()
            .filter(|a| a.seq == seq && js::trim(w) != js::trim(&a.phrase) && w.chars().count() > a.phrase.chars().count())
            .map(|a| a.id.clone());
        if let Some(id) = again {
            self.log("richiesto", json!({ "frase": w }));
            self.ask(id, w.into(), "");
        }
        // "you may close the conversation" said over the end of an answer: whisper heard it whole
        if !self.spec.group && !self.leave && asks_to_leave(w) {
            self.leave = true;
            let now = self.now();
            self.hangup_asked.get_or_insert(now);
            self.log("esce_su_richiesta", json!({ "whisper": w }));
        }
        self.wtext = Some((seq, w.into()));
        self.try_hint();
        if let Some((since, audio)) = self.ear_wait.take() {
            let waited = ms(self.now() - since);
            self.log("attesa_whisper", json!({ "ms": js::num(waited) }));
            self.play.push(&audio.concat());
        }
        for (_, e) in std::mem::take(&mut self.deferred) {
            self.reinjected.push_back(e);
        }
    }

    // ─── the brain ────────────────────────────────────────────────────────

    /// `Err` = the brain failed or was too slow (`brain::think_result`).
    pub fn think_done(&mut self, job: u64, result: Result<Thought, String>) {
        let Some(Question { id, round, phrase, t0 }) = self.jobs.think.remove(&job) else { return };
        if self.ended {
            return;
        }
        let now = self.now();
        self.last_gemini = now;
        let took = js::num(ms(now - t0));
        // overtaken or redone with a longer transcript: this one no longer counts
        if self.asking.as_ref().is_none_or(|a| a.round != round) {
            return self.log("pensiero_scartato", json!({ "ms": took }));
        }
        self.asking = None;
        self.await_answer = None;
        let assistant = self.spec.persona.assistant.clone();
        let t = match result {
            Ok(t) => t,
            Err(why) => {
                // the brain does not answer: the phrase goes to the agent's chat
                self.log("pensiero_fallito", json!({ "ms": took, "errore": why }));
                let task = format!("Al telefono {} ti ha chiesto: «{phrase}». Rispondigli.", self.spec.persona.name);
                self.out.handoffs += 1;
                let reply = format!("{assistant} ci deve guardare: di' in tre parole che ci guardi e che ti fai sentire.");
                return self.hand_off(task.clone(), Handoff::Fallback { id, task, reply });
            }
        };
        self.log("pensato", json!({ "ms": took, "di": t.say, "affida": t.task, "chiudi": t.close }));
        self.last_thought = (!t.say.is_empty()).then(|| LastThought { phrase: phrase.clone(), say: t.say.clone(), at: now });
        // the results it already had in front: it tells them, Gemini does not repeat them
        let known = self.reply_at.iter().filter(|a| **a <= self.ask_built_at).count().min(self.replies.len());
        if known > 0 && !t.say.is_empty() {
            let results = self.replies.iter().take(known).cloned().collect::<Vec<_>>().join(" ");
            if echo_of(&results, &t.say) {
                self.replies.drain(..known);
                self.reply_at.drain(..known);
                self.reply_since = (!self.replies.is_empty()).then_some(now);
                self.log("risultato_nel_pensiero", json!({ "n": known }));
            }
        }
        // the quick voice has just said the same acknowledgement: the brain's one is not spoken
        let ack = self.ack_said.as_ref().filter(|a| a.0 == round).map(|a| a.1.clone());
        let doubled = !t.say.is_empty()
            && ack.as_ref().is_some_and(|a| echo_of(a, &t.say) || (!t.task.is_empty() && js::words(&t.say).len() <= 6));
        if doubled {
            self.log("risposta_doppia_evitata", json!({ "voce_veloce": ack, "di": t.say }));
            self.dialog.push(&format!("{assistant} (frase non detta, già coperta dal «ok»)"), &t.say);
        }
        if !t.task.is_empty() {
            self.dialog.push(&format!("[Lavoro affidato a {assistant}]"), &t.task);
        }
        let answer = Answer { id, round, say: if doubled { String::new() } else { t.say } };
        // the close is decided now; the tool answer waits for the handoff
        if t.close {
            self.hangup_asked.get_or_insert(now);
            self.log("chiude_jarvis", json!({ "esito": Value::Null }));
        }
        if t.task.is_empty() {
            return self.answer(answer);
        }
        self.out.handoffs += 1;
        self.hand_off(t.task.clone(), Handoff::Thought { task: t.task, answer });
    }

    fn answer(&mut self, a: Answer) {
        let result = if a.say.is_empty() {
            "ok".to_string()
        } else {
            self.answer_due = Some(self.now());
            let mut r = format!("{} risponde: «{}». Dillo adesso così, con naturalezza, senza aggiungere altro.", self.spec.persona.assistant, a.say);
            if let Some((_, line)) = self.ack_said.as_ref().filter(|s| s.0 == a.round) {
                r += &format!(" Hai appena detto «{line}» per prendere tempo: prosegui da lì, senza ripeterlo né ricominciare.");
            }
            r
        };
        self.tool_response(&a.id, ASK_TOOL, result);
    }

    // ─── the mouth and the quick voice ────────────────────────────────────

    /// An event of the mouth session.
    pub fn on_mouth(&mut self, e: GeminiEvent) {
        if self.ended {
            return;
        }
        match e {
            GeminiEvent::Gone { .. } => {
                // without the mouth the recorded fillers remain: the call goes on
                self.log("bocca_chiusa", json!({}));
                if self.mouth_open {
                    self.port.close(Line::Mouth);
                }
                self.mouth_open = false;
                self.mouth_ready = false;
                self.mouth_live = false;
            }
            GeminiEvent::Ready { .. } => self.mouth_ready = true,
            GeminiEvent::Audio(voice) => {
                if !self.mouth_live || self.generating {
                    return;
                }
                if let Some((round, since)) = self.mouth_wait.take() {
                    self.acked_round = round;
                    let now = self.now();
                    self.log("riconosciuto", json!({ "dopo_ms": js::num(ms(now - self.asked_at)), "bocca_ms": js::num(ms(now - since)) }));
                }
                let resampled = self.mouth_rs.push(&voice);
                let pcm = self.mouth_stretch.push(&resampled);
                self.play.push(&pcm);
            }
            GeminiEvent::GenerationDone | GeminiEvent::TurnComplete => {
                if self.mouth_live {
                    let tail = self.mouth_stretch.flush();
                    self.play.push(&tail);
                    self.play.turn_done = true;
                }
                self.mouth_live = false;
            }
            _ => {}
        }
    }

    /// The quick voice's answer: a line, or nothing.
    pub fn quick_done(&mut self, job: u64, line: Option<String>) {
        let Some(kind) = self.jobs.quick.remove(&job) else { return };
        if self.ended {
            return;
        }
        let said = line.as_deref().filter(|l| !l.is_empty());
        match kind {
            Quick::Ack { round, t0 } => {
                let took = ms(self.now() - t0);
                self.log("voce_veloce", json!({ "ms": js::num(took), "frase": line }));
                let Some(l) = said else { return };
                if self.asking.as_ref().is_some_and(|a| a.round == round && ack_fits(l, &a.phrase)) {
                    self.ack_line = Some((round, l.into()));
                } else {
                    self.log("voce_veloce_scartata", json!({ "frase": l }));
                }
            }
            Quick::Progress => {
                self.progress_asking = false;
                match said {
                    Some(l) if !self.said_steps.iter().any(|s| echo_of(s, l)) => self.step_line = Some((l.into(), self.now())),
                    _ => self.log("passo_saltato", json!({ "frase": line })),
                }
            }
        }
    }

    // ─── what the channel says ────────────────────────────────────────────

    /// The other side answered (outgoing call).
    pub fn answered(&mut self) {
        if self.ended || self.answered_at.is_some() {
            return;
        }
        let now = self.now();
        self.answered_at = Some(now);
        self.last_voice = now;
        self.log("risposto", json!({ "squilli_ms": js::num(ms(now - self.start)) }));
    }

    /// The agent's answer to a job handed off from this call.
    pub fn reply(&mut self, text: &str) {
        if self.ended {
            return;
        }
        self.waiting_jobs = self.waiting_jobs.saturating_sub(1);
        self.log("risultato", json!({ "testo": js::take_chars(text, 300) }));
        let who = format!("[Risultato di un lavoro affidato a {}, ARRIVATO ma NON ancora detto a voce al chiamante]", self.spec.persona.assistant);
        self.dialog.push(&who, js::take_chars(text, 1500));
        let now = self.now();
        self.replies.push_back(text.into());
        self.reply_at.push_back(now);
        self.reply_since.get_or_insert(now);
    }

    /// The steps of the handed-off job in progress, the whole list of the turn.
    pub fn progress(&mut self, steps: &[String]) {
        if self.ended {
            return;
        }
        // a shorter list = a new turn of the agent has started
        if steps.len() < self.steps_seen {
            self.steps_seen = 0;
        }
        let now = self.now();
        if steps.len() > self.steps_seen
            && self.waiting_jobs > 0
            && self.mouth_ready
            && !self.progress_asking
            && now - self.progress_said >= PROGRESS_EVERY
            && now - self.job_at >= PROGRESS_FROM
            && self.cfg.quick
        {
            let fresh = &steps[self.steps_seen.max(steps.len().saturating_sub(4))..];
            self.steps_seen = steps.len();
            self.progress_asking = true;
            let (system, user) = brain::progress_prompt(&self.spec.persona, &self.job_task, fresh);
            let job = self.jobs.id();
            self.jobs.quick.insert(job, Quick::Progress);
            self.port.quick(job, system, user);
        }
    }

    /// The call is over from outside: they hung up, refused, the audio closed.
    pub fn ended_by_peer(&mut self, why: &str) {
        self.finish(why.into(), false);
    }

    /// The service is stopping, or the channel's socket dropped.
    pub fn shutdown(&mut self) {
        self.finish("servizio fermo".into(), true);
    }

    // ─── the end ──────────────────────────────────────────────────────────

    pub(super) fn finish(&mut self, reason: String, ours: bool) {
        if self.ended {
            return;
        }
        self.ended = true;
        self.port.close(Line::Main);
        if self.mouth_open {
            self.port.close(Line::Mouth);
        }
        // what the other side was saying when the call dropped, without a closed turn
        let heard = js::trim(&self.heard).to_string();
        self.out.heard += &heard;
        self.out.heard = js::trim(&self.out.heard).to_string();
        // on behalf the outcome reports whisper's words: the ones in flight and the last phrase are awaited
        if matches!(self.spec.direction, crate::prompts::Direction::OnBehalf { .. }) && self.cfg.whisper {
            self.collecting = true;
            if self.utt.len() >= 16000 * 4 / 10 {
                self.turn_pcm.extend_from_slice(&self.utt);
                let seq = self.utt_seq + 1;
                self.turn_of.push((seq, self.turn_id));
                let phrase = std::mem::take(&mut self.turn_pcm);
                self.whisper_job(Heard::Final(seq), phrase);
            }
            let waiting: HashSet<u64> = self
                .jobs
                .whisper
                .iter()
                .filter(|(_, k)| matches!(k, Heard::Phrase(_) | Heard::Final(_)))
                .map(|(job, _)| *job)
                .collect();
            let none = waiting.is_empty();
            self.ending = Some((reason, ours, waiting));
            if none {
                self.collected();
            }
            return;
        }
        self.conclude(reason, ours);
    }

    /// The host calls this 3 s after the end if there is still no outcome.
    pub fn epilogue_timeout(&mut self) {
        self.collected();
    }

    fn collected(&mut self) {
        let Some((reason, ours, _)) = self.ending.take() else { return };
        self.collecting = false;
        if !self.whispered.is_empty() {
            let mut all = self.whispered.clone();
            all.sort_by_key(|w| w.0);
            let turn = |seq: u64| self.turn_of.iter().find(|t| t.0 == seq).map(|t| t.1);
            // whisper of the whole turn: the next phrase of the same turn already contains the one before
            let kept: Vec<&str> = all
                .iter()
                .enumerate()
                .filter(|(i, w)| all.get(i + 1).is_none_or(|next| turn(w.0) != turn(next.0)))
                .map(|(_, w)| w.1.as_str())
                .collect();
            self.out.heard = kept.join(" ");
        }
        self.conclude(reason, ours);
    }

    fn conclude(&mut self, reason: String, ours: bool) {
        // with no answer there is nothing to hear: the empty file is removed
        if let Some(recorder) = self.recorder.take() {
            if let Ok(path) = recorder.finish() {
                if self.answered_at.is_some() {
                    self.out.recording = Some(path);
                } else {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        let now = self.now();
        self.out.reason = reason;
        self.out.ours = ours;
        self.out.answered = self.answered_at.is_some();
        self.out.talk_s = self.answered_at.map_or(0.0, |at| ((now - at) / 1000.0).floor());
        let usd = js::round(self.out.usage.usd() * 10000.0) / 10000.0;
        self.log(
            "fine",
            json!({ "motivo": self.out.reason, "secondi": js::num(self.out.talk_s), "turni": self.out.turns, "affidati": self.out.handoffs, "usd": js::num(usd) }),
        );
        self.outcome = Some(self.out.clone());
    }
}
