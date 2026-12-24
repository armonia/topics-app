//! The clock of a call and the other side's audio (`call-audio.ts`): the 60 ms
//! tick and the frames from the phone.

use super::{Call, CallPort, Heard, Line};
use crate::gemini::Cmd;
use crate::js;
use crate::natural::echo_of;
use crate::pcm::{Gate, FRAME, FRAME_MS};
use crate::prompts::reply_text;
use crate::rules::*;
use serde_json::{json, Value};

impl<P: CallPort> Call<P> {
    /// One tick of the 60 ms clock.
    pub fn tick(&mut self) {
        if !self.ended {
            self.step();
        }
    }

    fn step(&mut self) {
        let now = self.now();
        let Some(at) = self.answered_at else {
            if now - self.start > RING_MAX {
                self.finish("nessuna risposta".into(), true);
            }
            return;
        };
        // a greeting as soon as they answer ended over their "Hello?", which cut it
        if self.opened && !self.released {
            let quiet = now - self.last_voice >= GREET_QUIET;
            let waited = now - at;
            if (self.heard_after_answer && quiet) || (!self.heard_after_answer && waited >= GREET_SILENT) || waited >= GREET_MAX {
                self.released = true;
                self.vad.close_gate();
                self.log("saluto", json!({ "dopo_ms": js::num(ms(waited)), "ha_detto_pronto": self.heard_after_answer, "pronto_ms": self.play.queued_ms() }));
            }
        }
        // a frame at every tick, voice or silence: the other phone expects a continuous stream
        let mut f = None;
        if self.released && !self.paused {
            f = self.pending_frame.take().or_else(|| self.play.next_frame());
            self.pending_frame = None;
        }
        // whisper does not answer: the interruption counts
        if self.check.is_some_and(|(_, since, _)| now - since > CHECK_MAX) {
            self.cut("verifica_scaduta");
        }
        let voiced = f.is_some();
        let frame = f.unwrap_or_else(|| if self.released && !self.spec.group { self.amb.frame(FRAME, false) } else { vec![0; FRAME] });
        if self.port.backlogged() {
            if voiced {
                self.pending_frame = Some(frame);
            }
        } else {
            if !self.port.to_peer(&frame) {
                return self.finish("audio chiuso".into(), false);
            }
            if let Some(r) = self.recorder.as_mut() {
                r.said(&frame);
            }
        }
        let speaking = self.speaking();
        if self.spec.group && speaking && (self.named || self.text_turn || self.play_named) {
            self.addressed_until = Some(now + FOLLOW_UP);
        }
        if !speaking && !self.generating {
            self.play_named = false;
        }
        if self.name_wait.as_ref().is_some_and(|(since, _)| now - since > NAME_WAIT) {
            let audio = self.name_wait.take().map(|w| w.1).unwrap_or_default();
            self.drop_rest = true;
            let samples: usize = audio.iter().map(Vec::len).sum();
            self.log("non_per_jarvis", json!({ "sentito": js::trim(&self.heard), "ms_non_detti": samples / 16 }));
        }
        if self.released && !self.greeted && self.out.turns > 0 && !speaking && !self.generating {
            self.greeted = true;
            if self.late_held.is_some() {
                self.pass_late(true);
            }
        } else if self.greeted && self.late_held.is_some() && !speaking && !self.generating {
            self.pass_late(false);
        }
        let free = !speaking
            && !self.generating
            && !self.vad.is_open()
            && self.replies.is_empty()
            && !self.leave
            && self.hangup_asked.is_none()
            && self.mouth_ready;
        // held until the brain has been silent for QUICK_HOLD_MS: a quicker answer speaks alone
        if self.mouth_open && free && now - self.asked_at >= QUICK_HOLD_MS {
            if let Some((round, line)) = self.ack_line.take() {
                if self.asking.as_ref().is_some_and(|a| a.round == round) && self.acked_round != round {
                    self.mouth_live = true;
                    self.mouth_wait = Some((round, now));
                    self.filler_armed = false;
                    self.filler_at = Some(now);
                    self.end_at = None;
                    self.ack_said = Some((round, line.clone()));
                    self.log("voce_veloce_detta", json!({ "dopo_ms": js::num(ms(now - self.asked_at)), "frase": line }));
                    self.mouth_say(line);
                }
            }
        }
        // a step ready while they talk is already old: maybe they are correcting that job
        if self.step_line.as_ref().is_some_and(|(_, ready)| now - ready > 6000.0 || self.last_voice > *ready) {
            let line = self.step_line.take().map(|s| s.0).unwrap_or_default();
            self.log("passo_saltato", json!({ "frase": line }));
        }
        if self.mouth_open
            && free
            && self.waiting_jobs > 0
            && self.asking.is_none()
            && now - self.job_at >= PROGRESS_FROM
            && now - self.last_voice >= STEP_GAP
            && self.answer_due.is_none_or(|due| now - due > 8000.0)
            // their last phrase has not been taken by anyone yet; after 6 s it was noise
            && (self.answer_seq >= self.utt_seq || now - self.last_voice > 6000.0)
        {
            if let Some((line, _)) = self.step_line.take() {
                self.mouth_live = true;
                self.progress_said = now;
                self.log("passo_detto", json!({ "frase": line }));
                self.said_steps.push(line.clone());
                self.mouth_say(line);
            }
        }
        // the brain still thinks: "one more second", once per question
        if let Some(round) = self.asking.as_ref().map(|a| a.round) {
            if self.mouth_open
                && self.still_round != round
                && now - self.asked_at >= STILL_THINKING
                && !speaking
                && !self.generating
                && !self.vad.is_open()
                && self.replies.is_empty()
            {
                self.still_round = round;
                self.mouth_live = true;
                self.mouth_say("Ancora un secondo, ci sto ragionando.".into());
                self.log("ancora_un_secondo", json!({}));
            }
            // the quick voice said nothing within ACK_AFTER: a recorded one, once per question
            if self.acked_round != round
                && now - self.asked_at >= ACK_AFTER
                && self.greeted
                && !speaking
                && !self.generating
                && !self.vad.is_open()
                && self.mouth_wait.is_none_or(|(r, since)| r != round || now - since >= ACK_AFTER / 2.0)
                && self.spec.fillers.len() > ACK_FROM
                && self.replies.is_empty()
                && !self.leave
                && self.hangup_asked.is_none()
            {
                self.acked_round = round;
                self.ack_line = None;
                // the mouth came late: its audio is no longer heard over the recorded one
                self.mouth_live = false;
                self.mouth_wait = None;
                self.end_at = None;
                self.filler_armed = false;
                self.filler_at = Some(now);
                let acks = &self.spec.fillers[ACK_FROM..];
                self.play.push(&acks[self.filler_n % acks.len()]);
                self.play.turn_done = true;
                self.filler_n += 1;
                self.log("intercalare", json!({ "dopo_ms": js::num(ms(now - self.asked_at)), "cervello": true }));
            }
        }
        // a late answer: a "Mmh..." as a person would, no more than one every 8 s
        if let Some((end, len_ms, seq)) = self.end_at {
            if !self.spec.group
                && self.greeted
                && !speaking
                && !self.generating
                && len_ms >= 600
                && now - end >= FILLER_AFTER
                && self.utt_voice == seq
                && self.filler_at.is_none_or(|last| now - last > 8000.0)
                && !self.spec.fillers.is_empty()
                && self.filler_armed
                && self.asking.is_none()
                && self.replies.is_empty()
                && !self.leave
                && self.hangup_asked.is_none()
            {
                self.end_at = None;
                self.filler_armed = false;
                self.filler_at = Some(now);
                let short = &self.spec.fillers[..self.spec.fillers.len().min(ACK_FROM)];
                self.play.push(&short[self.filler_n % short.len()]);
                self.play.turn_done = true;
                self.filler_n += 1;
                self.log("intercalare", json!({ "dopo_ms": js::num(ms(now - end)) }));
            }
        }
        if self.ear_wait.as_ref().is_some_and(|(since, _)| now - since > EAR_WAIT) {
            if let Some((since, audio)) = self.ear_wait.take() {
                self.log("attesa_whisper_scaduta", json!({ "ms": js::num(ms(now - since)) }));
                self.play.push(&audio.concat());
            }
        }
        if self.deferred.first().is_some_and(|d| now - d.0 > ACTION_WAIT) {
            for (_, e) in std::mem::take(&mut self.deferred) {
                self.reinjected.push_back(e);
            }
        }
        // while the brain thinks Gemini waits for the tool answer: it is not mute
        if (self.generating || self.drop_rest) && !speaking && self.asking.is_none() && now - self.last_gemini > GEMINI_MUTE {
            self.generating = false;
            self.drop_rest = false;
            self.anchored = false;
            self.log("gemini_muto", json!({ "s": js::num(((now - self.last_gemini) / 1000.0).floor()) }));
        }
        if let Some((since, seq)) = self.await_answer {
            if now - since > ANSWER_MISSING && !self.generating && !speaking && !self.vad.is_open() && !self.spec.group && self.asking.is_none() {
                self.await_answer = None;
                if let Some((w_seq, text)) = self.wtext.clone() {
                    if w_seq == seq && self.hinted != seq {
                        self.hinted = seq;
                        self.text_turn = true;
                        self.log("risposta_mancata", json!({ "whisper": text }));
                        self.send_text(format!("[Al telefono ha appena detto: «{text}». Non hai risposto: rispondigli ora.]"));
                    }
                }
            }
        }
        if self.hangup_asked.is_some_and(|since| now - since > 8000.0) {
            self.hangup_when_said = true;
        }
        if self.hangup_when_said && !speaking && !self.generating {
            return self.finish(if self.idle_bye { "silenzio" } else { "chiusa da Jarvis" }.into(), true);
        }
        if now - at > MAX_CALL {
            return self.finish("durata massima".into(), true);
        }
        // while the brain thinks a result waits: its answer may already tell it
        if !speaking
            && !self.generating
            && !self.vad.is_open()
            && self.asking.is_none()
            && self.answer_due.is_none_or(|due| now - due > 8000.0)
        {
            if let Some(t) = self.replies.pop_front() {
                self.reply_at.pop_front();
                self.text_turn = true;
                let waited = self.reply_since.map_or(0.0, |since| ms(now - since));
                self.log("risultato_a_gemini", json!({ "attesa_ms": js::num(waited) }));
                self.reply_since = (!self.replies.is_empty()).then_some(now);
                // the result itself ends the silence
                self.last_sound = now;
                let text = reply_text(&t, &self.spec.persona);
                self.result_in_flight = Some(t);
                self.send_text(text);
            }
        }
        // with whisper, sound is presence only once it finds words in it
        if speaking || self.generating || (self.vad.is_open() && !self.cfg.whisper) {
            self.last_sound = now;
        }
        let calm = !speaking
            && !self.generating
            && !self.vad.is_open()
            && self.asking.is_none()
            && self.replies.is_empty()
            && !self.leave
            && self.hangup_asked.is_none();
        let wtext = self.wtext.as_ref().map_or("", |w| w.1.as_str());
        let still_there = if asks_to_wait(&format!("{} {wtext}", self.prev_heard)) { STILL_THERE_WAITING } else { STILL_THERE };
        if calm && self.greeted && !self.spec.group && !self.asked_still_there && self.waiting_jobs == 0 && now - self.last_sound > still_there {
            self.asked_still_there = true;
            self.text_turn = true;
            self.log("ci_sei", json!({ "s": js::num(((now - self.last_sound) / 1000.0).floor()) }));
            self.send_text("[Al telefono è in silenzio da mezzo minuto. Chiedigli in tre parole se c'è ancora, niente altro.]".into());
        }
        if calm
            && self.greeted
            && !self.spec.group
            && self.waiting_jobs > 0
            && self.job_notes < JOB_NOTES
            && now - self.last_sound > JOB_QUIET
            && now - self.job_note_at > JOB_NOTE_EVERY
            && (!self.mouth_open || self.mouth_ready)
        {
            self.job_notes += 1;
            self.job_note_at = now;
            self.log("ancora_al_lavoro", json!({ "s": js::num(((now - self.job_at) / 1000.0).floor()) }));
            let line = if self.job_notes == 1 {
                "Ci sto ancora lavorando, appena ho il risultato te lo dico."
            } else {
                "Ancora un attimo, ci sono quasi."
            };
            if self.mouth_open {
                self.mouth_live = true;
                self.port.send(Line::Mouth, Cmd::Text(line.into()));
            } else {
                self.text_turn = true;
                self.send_text(format!("[Il lavoro affidato è ancora in corso. Digli solo: «{line}»]"));
            }
        }
        let idle = if self.waiting_jobs > 0 { IDLE_WAITING } else { IDLE };
        if !speaking && !self.idle_bye && now - self.last_voice > idle {
            // the call does not drop in silence: a goodbye first
            if self.spec.group || !self.greeted {
                return self.finish("silenzio".into(), true);
            }
            self.idle_bye = true;
            self.text_turn = true;
            self.hangup_asked.get_or_insert(now);
            self.log("silenzio_saluta", json!({ "s": js::num(((now - self.last_voice) / 1000.0).floor()) }));
            self.send_text("[Nessuna risposta da troppo tempo: salutalo in una frase breve, la chiamata si chiude.]".into());
        }
    }

    /// PCM16 at 16 kHz from the phone, any length.
    pub fn peer_audio(&mut self, f: &[i16]) {
        if self.ended || self.answered_at.is_none() {
            return;
        }
        for frame in self.chunks.push(f) {
            self.peer_frame(&frame);
        }
    }

    /// Someone is on the line: the silence timers start again.
    pub(super) fn present(&mut self) {
        self.last_sound = self.now();
        self.asked_still_there = false;
        if self.idle_bye {
            self.idle_bye = false;
            self.hangup_asked = None;
            self.hangup_when_said = false;
            self.log("chiusura_annullata", json!({ "perche": "parla" }));
        }
    }

    fn spawn_whisper(&mut self, seq: u64, pcm: Vec<i16>) {
        if !self.cfg.whisper {
            return;
        }
        self.whisper_job(Heard::Phrase(seq), pcm);
    }

    pub(super) fn whisper_job(&mut self, kind: Heard, pcm: Vec<i16>) -> u64 {
        let job = self.jobs.id();
        self.jobs.whisper.insert(job, kind);
        self.port.whisper(job, pcm);
        job
    }

    fn peer_frame(&mut self, f: &[i16]) {
        if let Some(r) = self.recorder.as_mut() {
            r.heard(f);
        }
        let speaking = self.speaking();
        // the assistant finished while the other still talked: what was held back was real voice
        if !speaking && !self.barged && !self.held.is_empty() {
            self.release_held();
        }
        let gate = self.vad.push(f);
        if self.vad.voiced_run > 0 && self.early_seq == self.utt_seq + 1 {
            self.voiced_after_early = true;
        }
        if !speaking && self.vad.is_open() && self.vad.quiet() == EARLY_QUIET && !self.utt.is_empty() && !self.spec.group && self.cfg.whisper {
            let pcm: Vec<i16> = [self.turn_pcm.as_slice(), self.utt.as_slice()].concat();
            if pcm.len() >= 400 * 16 {
                let seq = self.utt_seq + 1;
                self.early_seq = seq;
                self.voiced_after_early = false;
                self.turn_of.push((seq, self.turn_id));
                self.spawn_whisper(seq, pcm);
            }
        }
        if self.vad.voiced_run > 0 {
            self.last_voice = self.now();
            if !self.cfg.whisper {
                self.present();
            }
            self.spoke_at = Some(self.last_voice);
            self.heard_after_answer = true;
        }
        // before the greeting their voice does not go to Gemini: it would answer in place of the greeting
        if !self.released {
            return;
        }
        // after the hang-up tool the other still talks: no hanging up in their face
        if !self.spec.group && !self.leave && self.hangup_asked.is_some() && self.vad.barges(BARGE_FRAMES) {
            self.hangup_asked = None;
            self.hangup_when_said = false;
            self.log("chiusura_annullata", json!({}));
        }
        // over the greeting only words whisper confirms interrupt
        let can_barge = self.greeted || (self.cfg.whisper && !self.spec.group);
        if speaking && !self.barged && can_barge && self.check.is_none() && self.vad.barges(BARGE_FRAMES) {
            if !self.cfg.whisper || self.spec.group {
                self.cut("interrotto");
            } else {
                self.check_seq += 1;
                let now = self.now();
                self.check = Some((self.check_seq, now, false));
                self.paused = !self.music_until.is_some_and(|until| now < until);
                let (db, floor) = self.vad.levels_db();
                self.log("forse_interrotto", json!({ "db": js::num(js::round(db)), "fondo": js::num(js::round(floor)), "in_pausa": self.paused }));
            }
        }
        if let Some((seq, since, false)) = self.check {
            if self.held.len() * FRAME_MS >= CHECK_AUDIO_MS && self.cfg.whisper {
                self.check = Some((seq, since, true));
                let audio = self.held.iter().flatten().copied().collect();
                self.whisper_job(Heard::Check(seq), audio);
            }
        }
        let hold = speaking && !self.barged;
        match gate {
            Gate::Closed => {}
            Gate::Send(frames) => {
                for fr in frames {
                    if hold {
                        self.held.push_back(fr);
                        if self.held.len() > HELD_MAX {
                            self.held.pop_front();
                        }
                    } else {
                        self.utt.extend_from_slice(&fr);
                        self.send(Cmd::Audio(fr));
                    }
                }
            }
            Gate::End(frame) => {
                // a phrase started before the assistant talked is real even if it ends while it answers
                let answered = hold;
                if hold {
                    let late = !self.greeted || self.cfg.whisper;
                    let held_ms = self.held.len() * FRAME_MS;
                    if late && !self.spec.group && self.utt.is_empty() && held_ms >= LATE_MIN_MS {
                        let mut kept = self.late_held.take().unwrap_or_default();
                        kept.extend(self.held.iter().cloned());
                        kept.drain(..kept.len().saturating_sub(HELD_MAX));
                        self.late_held = Some(kept);
                        self.log("tenuto_per_dopo", json!({ "ms": held_ms }));
                    } else if self.utt.is_empty() && self.check.is_none() && !self.held.is_empty() {
                        let (db, _) = self.vad.levels_db();
                        self.log("scartato_mentre_parlava", json!({ "ms": held_ms, "db": js::num(js::round(db)) }));
                    }
                    self.held.clear();
                    if self.check.take().is_some() {
                        self.paused = false;
                        self.log("ripreso", json!({ "perche": "suono breve" }));
                    }
                } else {
                    self.utt.extend_from_slice(&frame);
                    self.send(Cmd::Audio(frame));
                    self.send(Cmd::StreamEnd);
                    self.barged = false;
                }
                self.end_phrase(answered);
            }
        }
    }

    /// The bookkeeping of a finished phrase.
    fn end_phrase(&mut self, answered: bool) {
        if self.utt.is_empty() {
            return;
        }
        let phrase_len = self.utt.len();
        self.turn_pcm.append(&mut self.utt);
        let phrase_ms = phrase_len / 16;
        self.utt_seq += 1;
        let now = self.now();
        // already answered: the filler has nothing to cover
        self.end_at = (!answered).then_some((now, phrase_ms, self.utt_seq));
        if !answered && self.asking.is_none() {
            self.await_answer = Some((now, self.utt_seq));
        }
        let turn = self.turn_pcm.clone();
        self.log("fine_frase", json!({ "ms": phrase_ms, "turno_ms": turn.len() / 16 }));
        let early_done = self.early_seq == self.utt_seq && !self.voiced_after_early;
        if self.cfg.whisper && !self.spec.group && !early_done && turn.len() >= 400 * 16 {
            self.turn_of.push((self.utt_seq, self.turn_id));
            self.spawn_whisper(self.utt_seq, turn);
        }
        if self.clear_after_end {
            self.clear_after_end = false;
            self.turn_pcm.clear();
            self.turn_id += 1;
        }
    }

    /// What was said over the greeting, now that the greeting is over.
    fn pass_late(&mut self, in_greeting: bool) {
        let frames = self.late_held.take().unwrap_or_default();
        if frames.is_empty() {
            return;
        }
        // an "ok" over the end of "shall I send it?" is the answer
        let both = format!("{} {}", self.said, self.prev_said);
        let asked = js::trim(&both).ends_with('?');
        if !self.cfg.whisper {
            return self.pass(frames, in_greeting, None);
        }
        let audio = frames.concat();
        self.whisper_job(Heard::Late { frames, in_greeting, asked }, audio);
    }

    fn late_events(in_greeting: bool) -> (&'static str, &'static str) {
        if in_greeting { ("detto_nel_saluto", "scartato_nel_saluto") } else { ("detto_sopra", "scartato_sopra") }
    }

    fn pass(&mut self, frames: Vec<Vec<i16>>, in_greeting: bool, text: Option<String>) {
        let (said, dropped) = Self::late_events(in_greeting);
        let text = text.map_or(Value::Null, Value::from);
        if self.ended || self.vad.is_open() || !self.utt.is_empty() {
            return self.log(dropped, json!({ "perche": "parla di nuovo", "whisper": text }));
        }
        self.log(said, json!({ "ms": frames.len() * FRAME_MS, "whisper": text }));
        for f in frames {
            self.utt.extend_from_slice(&f);
            self.send(Cmd::Audio(f));
        }
        self.send(Cmd::StreamEnd);
        self.end_phrase(false);
    }

    /// Whisper's verdict on what was said over the greeting.
    pub(super) fn late_heard(&mut self, frames: Vec<Vec<i16>>, in_greeting: bool, asked: bool, t: Option<String>) {
        let (_, dropped) = Self::late_events(in_greeting);
        let names = [self.spec.persona.name.as_str(), self.spec.persona.assistant.as_str()];
        if let Some(t) = &t {
            if js::trim(t).is_empty()
                || (in_greeting && only_greeting(t, &names))
                || (only_listening(t) && !asked)
                || echo_of(&self.said, t)
                || echo_of(&self.prev_said, t)
            {
                return self.log(dropped, json!({ "perche": "eco o saluto", "whisper": t }));
            }
        }
        // after the greeting it is said only if whisper heard words
        if t.is_none() && !in_greeting {
            return self.log(dropped, json!({ "perche": "whisper muto", "whisper": Value::Null }));
        }
        self.pass(frames, in_greeting, t);
    }
}
