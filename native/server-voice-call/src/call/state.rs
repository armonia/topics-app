//! The moves every handler shares (`call-state.ts`).

use super::{Ask, Call, CallPort, Line, Question, Quick};
use crate::brain::{self, Doubt};
use crate::gemini::Cmd;
use crate::js;
use crate::natural::heard_wrong;
use crate::pcm::FRAME_MS;
use crate::rules::{only_listening, readings_differ};
use serde_json::json;

impl<P: CallPort> Call<P> {
    pub(super) fn send(&mut self, cmd: Cmd) {
        self.port.send(Line::Main, cmd);
    }

    pub(super) fn send_text(&mut self, text: String) {
        self.send(Cmd::Text(text));
    }

    /// Says a fixed line with the mouth; false when there is none.
    pub(super) fn mouth_say(&mut self, line: String) -> bool {
        if self.mouth_open {
            self.port.send(Line::Mouth, Cmd::Text(line));
        }
        self.mouth_open
    }

    pub(super) fn speaking(&self) -> bool {
        self.play.is_playing() || self.pending_frame.is_some()
    }

    /// The held voice goes to Gemini.
    pub(super) fn release_held(&mut self) {
        while let Some(h) = self.held.pop_front() {
            self.utt.extend_from_slice(&h);
            self.send(Cmd::Audio(h));
        }
    }

    /// The assistant really goes quiet: what is left of the answer is dropped.
    pub(super) fn cut(&mut self, event: &str) {
        self.barged = true;
        self.check = None;
        self.paused = false;
        let not_said = (self.play.clear() / 16) as f64 + if self.pending_frame.is_some() { FRAME_MS as f64 } else { 0.0 };
        self.pending_frame = None;
        self.stretch.reset();
        self.mouth_live = false;
        self.mouth_stretch.reset();
        self.drop_rest = self.generating;
        // the text runs ahead of the voice: only the share of the answer played out was heard
        let words = js::words(&self.said);
        if !words.is_empty() && self.answer_ms > 0.0 {
            let share = ((self.answer_ms - not_said) / self.answer_ms).clamp(0.0, 1.0);
            let n = (js::round(words.len() as f64 * share) as usize).min(words.len());
            let kept = words[..n].join(" ");
            self.said_heard = Some(if kept.is_empty() {
                "(interrotto prima che sentisse qualcosa)".into()
            } else {
                format!("{kept}… (interrotto qui: il resto non l'ha sentito)")
            });
            if share < 0.9 {
                let part = if kept.is_empty() { "niente" } else { &kept };
                self.send(Cmd::Note(format!("[Ti ha interrotto: della tua ultima risposta ha sentito solo «{part}». Il resto non l'ha sentito: se serve, ridillo.]")));
            }
        }
        let (db, floor) = self.vad.levels_db();
        self.log(event, json!({ "ms_non_detti": js::num(not_said), "db": js::num(js::round(db)), "fondo": js::num(js::round(floor)) }));
        // the interrupted goodbye was not heard: closing now would hang up in their face
        if !self.spec.group && !self.leave && self.hangup_asked.is_some() {
            self.hangup_asked = None;
            self.hangup_when_said = false;
            self.log("chiusura_annullata", json!({}));
        }
        self.release_held();
    }

    /// Fixes which phrase the answer in progress replies to.
    pub(super) fn anchor(&mut self) {
        if self.anchored {
            return;
        }
        self.anchored = true;
        self.answer_seq = if self.utt.is_empty() { self.utt_seq } else { self.utt_seq + 1 };
        if !self.utt.is_empty() {
            self.clear_after_end = true;
        } else if !self.turn_pcm.is_empty() {
            self.turn_pcm.clear();
            self.turn_id += 1;
        }
    }

    /// A phrase goes to the brain.
    pub(super) fn ask(&mut self, id: String, phrase: String, heard: &str) {
        if !self.brain_on {
            return;
        }
        self.ask_gen += 1;
        let round = self.ask_gen;
        // one or two words and whisper heard nothing: a guess on them made the brain answer a question never asked
        let uncertain = self.cfg.whisper && self.empty_seq == Some(self.answer_seq) && js::words(&phrase).len().max(1) <= 2;
        let two = self.cfg.whisper && readings_differ(&phrase, heard);
        let doubt = if two {
            Doubt::Two
        } else if uncertain {
            Doubt::Partial
        } else {
            Doubt::None
        };
        let user = brain::user_turn(&self.dialog, &self.spec.persona.name, &phrase, heard, doubt);
        self.ask_built_at = self.now();
        if self.asking.is_none() {
            self.asked_at = self.now();
            // with a result already in hand "ok, I am on it" is false, and a bare "ok" needs none
            if !self.replies.is_empty() {
                self.acked_round = round;
            } else if self.cfg.quick && self.mouth_open && !two && !only_listening(&phrase) && !only_listening(heard) {
                let t0 = self.now();
                let job = self.jobs.id();
                self.jobs.quick.insert(job, Quick::Ack { round, t0 });
                let (system, user) = brain::ack_prompt(&phrase);
                self.port.quick(job, system, user);
            }
        }
        self.asking = Some(Ask { id: id.clone(), round, phrase: phrase.clone(), seq: self.answer_seq });
        self.await_answer = None;
        let t0 = self.now();
        let job = self.jobs.id();
        self.jobs.think.insert(job, Question { id, round, phrase, t0 });
        self.port.think(job, self.brain_sys.clone(), user);
    }

    /// Gemini asks to repeat (or answers something else) a phrase whisper understood: it gets the transcript.
    pub(super) fn try_hint(&mut self) {
        let Some((seq, text)) = self.wtext.clone() else { return };
        if seq != self.answer_seq || self.hinted == seq || self.spec.group || self.hangup_asked.is_some() {
            return;
        }
        let said_empty = js::trim(&self.said).is_empty();
        let source = if said_empty { &self.prev_said } else { &self.said }.to_lowercase();
        let asks_repeat = ["ripet", "non ho capito", "non ti sento", "in italiano", "sentito male"].iter().any(|p| source.contains(p));
        let answering = !self.text_turn && (!said_empty || self.ear_wait.is_some()) && !js::trim(&self.heard).is_empty();
        let g = if js::trim(&self.heard).is_empty() { self.prev_heard.clone() } else { self.heard.clone() };
        // the brain has already answered whisper's very phrase: correcting Gemini would say it twice
        let norm = |x: &str| js::trim(&crate::js::re!(r"[\s\x{feff}--\x{85}]+").replace_all(&x.to_lowercase(), " ")).to_string();
        let brain_answered = self.brain_on && self.last_thought.as_ref().is_some_and(|t| norm(&t.phrase) == norm(&text));
        if !brain_answered && (asks_repeat || (answering && !self.brain_on)) && heard_wrong(&g, &text) {
            self.hinted = seq;
            if self.ear_wait.take().is_some() {
                self.log("risposta_buttata", json!({}));
            }
            self.play.clear();
            self.stretch.reset();
            self.drop_rest = self.generating;
            self.log("capito_male", json!({ "gemini": js::trim(&g), "whisper": text }));
            self.text_turn = true;
            self.send_text(format!("[Al telefono hai capito male la sua ultima frase. Ha detto: «{text}». Rispondi a questo: non chiedergli di ripetere e non scusarti a lungo.]"));
        }
    }
}
