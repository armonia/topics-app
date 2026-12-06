//! Ciò che rende la telefonata naturale oltre alle parole: la velocità della voce (regolabile a voce, senza cambiarne il
//! tono), il fondo di una stanza al posto del silenzio digitale, i tasti mentre Jarvis lavora, e la seconda opinione di
//! whisper sulle frasi che Gemini capisce male.

/// Velocità di partenza: il proprietario la voleva più svelta di quella di Gemini (12/11). Si cambia a voce e resta.
pub const DEFAULT_SPEED: f32 = 1.12;
pub const MIN_SPEED: f32 = 0.8;
pub const MAX_SPEED: f32 = 1.6;

pub fn clamp_speed(v: f64) -> f32 {
    (v as f32).clamp(MIN_SPEED, MAX_SPEED)
}

// WSOLA a 16 kHz: finestre di 40 ms, passo d'uscita 20 ms, ricerca dell'allineamento entro ±10 ms. Accorcia o allunga
// la voce senza cambiarne l'altezza: si ripetono o saltano pezzi di periodo, cuciti dove la forma d'onda combacia.
const N: usize = 640;
const HS: usize = N / 2;
const TOL: usize = 160;

pub struct Stretch {
    pub rate: f32,
    inp: Vec<f32>,
    // indice assoluto di inp[0]
    base: usize,
    // posizione nominale (assoluta) della prossima finestra
    ana: f64,
    // inizio (assoluto) dell'ultima finestra scelta
    prev: Option<usize>,
    acc: Vec<f32>,
    win: Vec<f32>,
}

impl Stretch {
    pub fn new(rate: f32) -> Self {
        let win = (0..N).map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / N as f32).cos()).collect();
        Self { rate, inp: vec![], base: 0, ana: 0.0, prev: None, acc: vec![0.0; N], win }
    }

    fn bypass(&self) -> bool {
        (self.rate - 1.0).abs() < 0.01
    }

    /// Dimentica tutto: la risposta è stata interrotta, o è finita.
    pub fn reset(&mut self) {
        let rate = self.rate;
        *self = Self::new(rate);
    }

    fn at(&self, abs: usize) -> f32 {
        self.inp[abs - self.base]
    }

    pub fn push(&mut self, samples: &[i16]) -> Vec<i16> {
        if self.bypass() && self.prev.is_none() && self.inp.is_empty() {
            return samples.to_vec();
        }
        self.inp.extend(samples.iter().map(|&s| s as f32));
        let mut out = vec![];
        loop {
            let end = self.base + self.inp.len();
            let a = self.ana.round() as usize;
            let s = match self.prev {
                None => {
                    if a + N > end {
                        break;
                    }
                    // la prima finestra parte intera, senza la rampa d'entrata: niente attacco attenuato
                    for i in 0..N {
                        self.acc[i] = if i < HS { self.at(a + i) } else { self.win[i] * self.at(a + i) };
                    }
                    a
                }
                Some(p) => {
                    if a + TOL + N > end || p + HS + N > end {
                        break;
                    }
                    let lo = a.saturating_sub(TOL).max(self.base);
                    let (mut best, mut best_c) = (a, f32::NEG_INFINITY);
                    for cand in lo..=a + TOL {
                        let mut c = 0.0f32;
                        for i in (0..N).step_by(2) {
                            c += self.at(p + HS + i) * self.at(cand + i);
                        }
                        if c > best_c {
                            (best, best_c) = (cand, c);
                        }
                    }
                    for i in 0..N {
                        self.acc[i] += self.win[i] * self.at(best + i);
                    }
                    best
                }
            };
            out.extend(self.acc[..HS].iter().map(|&x| x.round().clamp(-32768.0, 32767.0) as i16));
            self.acc.copy_within(HS.., 0);
            self.acc[HS..].fill(0.0);
            self.prev = Some(s);
            self.ana += HS as f64 * self.rate as f64;
            // ciò che sta prima della finestra più vecchia che può ancora servire non serve più
            let keep = s.min((self.ana as usize).saturating_sub(TOL));
            if keep > self.base + 4 * N {
                self.inp.drain(..keep - self.base);
                self.base = keep;
            }
        }
        out
    }

    /// Fine della risposta: il resto esce com'è. La coda della finestra in sospeso più la sua metà mancante danno
    /// esattamente l'ingresso (le due metà della finestra di Hann sommano a 1), quindi niente scatto.
    pub fn flush(&mut self) -> Vec<i16> {
        let end = self.base + self.inp.len();
        let from = match self.prev {
            Some(p) => p + HS,
            None => (self.ana.round() as usize).max(self.base),
        };
        let out = if from < end { (from..end).map(|i| self.at(i).round().clamp(-32768.0, 32767.0) as i16).collect() } else { vec![] };
        self.reset();
        out
    }
}

/// Il fondo della telefonata: una stanza al posto del silenzio digitale (che al telefono suona come linea caduta) e,
/// mentre Jarvis lavora a un compito, i tasti di una tastiera.
pub struct Ambience {
    rng: u64,
    pink: [f32; 3],
    // campioni al prossimo tasto; tasti rimasti nella parola
    next_key: usize,
    word_left: u32,
    // tasto in corso: campioni rimasti e ampiezza
    click: usize,
    click_amp: f32,
    hp: f32,
}

const ROOM_AMP: f32 = 40.0; // ~-58 dBFS
const KEY_AMP: f32 = 900.0; // picco ~-31 dBFS: si sente, e l'eco che torna resta sotto la soglia della voce

impl Default for Ambience {
    fn default() -> Self {
        Self { rng: 0x9E37_79B9_7F4A_7C15, pink: [0.0; 3], next_key: 8000, word_left: 0, click: 0, click_amp: 0.0, hp: 0.0 }
    }
}

impl Ambience {
    fn rand(&mut self) -> f32 {
        // xorshift: basta che non si ripeta a orecchio
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 7;
        self.rng ^= self.rng << 17;
        (self.rng >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0
    }

    fn range(&mut self, lo: usize, hi: usize) -> usize {
        lo + ((self.rand() * 0.5 + 0.5) * (hi - lo) as f32) as usize
    }

    /// Un fotogramma di fondo: stanza, e tasti se `typing`.
    pub fn frame(&mut self, len: usize, typing: bool) -> Vec<i16> {
        (0..len)
            .map(|_| {
                let w = self.rand();
                // rumore rosa (Kellet, versione corta): meno sibilo del bianco
                self.pink[0] = 0.997 * self.pink[0] + 0.029 * w;
                self.pink[1] = 0.985 * self.pink[1] + 0.032 * w;
                self.pink[2] = 0.950 * self.pink[2] + 0.048 * w;
                let mut x = (self.pink[0] + self.pink[1] + self.pink[2] + 0.02 * w) * ROOM_AMP * 4.0;
                if typing {
                    if self.click == 0 {
                        if self.next_key == 0 {
                            self.click = 110; // ~7 ms
                            self.click_amp = KEY_AMP * (0.6 + 0.4 * (self.rand() * 0.5 + 0.5));
                            self.next_key = if self.word_left > 0 {
                                self.word_left -= 1;
                                self.range(1400, 3200) // 90-200 ms fra due tasti
                            } else {
                                self.word_left = self.range(2, 8) as u32;
                                self.range(5000, 16000) // 0,3-1 s fra due parole
                            };
                        } else {
                            self.next_key -= 1;
                        }
                    }
                    if self.click > 0 {
                        let e = self.click as f32 / 110.0;
                        let n = self.rand();
                        // passa-alto: un clic secco, non un tonfo
                        let h = n - self.hp;
                        self.hp = n;
                        x += h * self.click_amp * e * e;
                        self.click -= 1;
                    }
                }
                x.round().clamp(-32768.0, 32767.0) as i16
            })
            .collect()
    }
}

/// Gemini ha capito male? Il suo «sentito» contro whisper sulla stessa frase. Al telefono Gemini scambia le frasi brevi
/// per un'altra lingua («ah ho capito» → «cadê?», «di mia madre è malata», 12/11) e risponde «non ho capito»; whisper
/// sullo stesso audio le sente giuste.
pub fn misheard(gemini: &str, whisper: &str) -> bool {
    let words = |t: &str| -> Vec<String> {
        t.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 3 && !w.chars().all(|c| c.is_ascii_digit())).map(String::from).collect()
    };
    let w = words(whisper);
    if w.is_empty() {
        return false;
    }
    if gemini.trim().is_empty() {
        return true;
    }
    // lettere che in italiano non ci sono: ã ê ç ñ ¿ ü ß, hangul...
    let italian = |c: char| c.is_ascii() || "àèéìíòóùúÀÈÉÌÒÙ«»’“”…".contains(c);
    if !gemini.chars().all(italian) {
        return true;
    }
    let g = words(gemini);
    let stem = |s: &str| s.chars().take(4).collect::<String>();
    let hit = w.iter().filter(|x| g.iter().any(|y| stem(y) == stem(x))).count();
    w.len() >= 2 && (hit as f32) < 0.5 * w.len() as f32
}

/// Le frasi che whisper inventa sul rumore: non sono di chi parla.
fn whisper_noise(t: &str) -> bool {
    let t = t.to_lowercase();
    let bare: String = t.chars().filter(|c| c.is_alphanumeric() || c.is_whitespace()).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    // frasi intere che whisper scrive su musica e silenzio (Groq non dà no_speech_prob: vale sempre 0); su accordi
    // senza parole il 12/11 ha scritto «Grazie a tutti»
    ["grazie", "grazie a tutti", "grazie per lascolto", "grazie per la visione", "buona visione"].contains(&bare.as_str())
        || ["sottotitoli", "amara.org", "iscriviti", "qtss", "a cura di"].iter().any(|p| t.contains(p))
}

/// Whisper (large-v3-turbo su Groq, gratis, ~0,4 s) su una frase, PCM a 16 kHz. Ok(None) = nessuna parola
/// (musica, rumore); Err = whisper non ha risposto.
pub async fn whisper(key: &str, pcm: &[i16]) -> Result<Option<String>, ()> {
    whisper_raw(key, pcm).await.ok_or(()).map(|t| t.filter(|t| !t.is_empty() && !whisper_noise(t)))
}

/// È la sua voce rimandata dal telefono? Le parole sentite stanno quasi tutte in ciò che Jarvis sta dicendo.
pub fn echo_of(said: &str, heard: &str) -> bool {
    let words = |t: &str| -> Vec<String> { t.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() >= 3).map(String::from).collect() };
    let (h, s) = (words(heard), words(said));
    !h.is_empty() && h.iter().filter(|w| s.contains(w)).count() * 10 >= h.len() * 6
}

async fn whisper_raw(key: &str, pcm: &[i16]) -> Option<Option<String>> {
    let path = std::env::temp_dir().join(format!("jc-frase-{}-{}.wav", std::process::id(), pcm.len()));
    std::fs::write(&path, wav16k(pcm)).ok()?;
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        tokio::process::Command::new("/usr/bin/curl")
            .args(["-s", "--max-time", "4", "https://api.groq.com/openai/v1/audio/transcriptions", "-H"])
            .arg(format!("Authorization: Bearer {key}"))
            .args(["-F", "model=whisper-large-v3-turbo", "-F", "language=it", "-F", "response_format=verbose_json", "-F"])
            .arg(format!("file=@{}", path.display()))
            .output(),
    )
    .await;
    let _ = std::fs::remove_file(&path);
    let v: serde_json::Value = serde_json::from_slice(&out.ok()?.ok()?.stdout).ok()?;
    let segments = v["segments"].as_array()?;
    let text: String = segments
        .iter()
        .filter(|s| s["no_speech_prob"].as_f64().unwrap_or(0.0) < 0.5 && s["avg_logprob"].as_f64().unwrap_or(0.0) > -1.0)
        .filter_map(|s| s["text"].as_str())
        .collect::<Vec<_>>()
        .join(" ");
    Some(Some(text.trim().to_string()))
}

pub fn wav16k(pcm: &[i16]) -> Vec<u8> {
    let data = super::pcm::i16_to_le(pcm);
    let mut h = Vec::with_capacity(44 + data.len());
    h.extend(b"RIFF");
    h.extend((36 + data.len() as u32).to_le_bytes());
    h.extend(b"WAVEfmt ");
    h.extend(16u32.to_le_bytes());
    h.extend(1u16.to_le_bytes());
    h.extend(1u16.to_le_bytes());
    h.extend(16000u32.to_le_bytes());
    h.extend(32000u32.to_le_bytes());
    h.extend(2u16.to_le_bytes());
    h.extend(16u16.to_le_bytes());
    h.extend(b"data");
    h.extend((data.len() as u32).to_le_bytes());
    h.extend(data);
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(len: usize, hz: f32) -> Vec<i16> {
        (0..len).map(|i| ((i as f32 * hz * 2.0 * std::f32::consts::PI / 16000.0).sin() * 8000.0) as i16).collect()
    }

    fn pitch(x: &[i16]) -> f32 {
        let crossings = x.windows(2).filter(|w| w[0] < 0 && w[1] >= 0).count();
        crossings as f32 * 16000.0 / x.len() as f32
    }

    #[test]
    fn faster_speech_is_shorter_but_keeps_its_pitch() {
        let input = tone(32000, 180.0);
        let mut s = Stretch::new(1.25);
        let mut out = vec![];
        // a pezzi di misura qualsiasi, come arrivano da Gemini
        for c in input.chunks(777) {
            out.extend(s.push(c));
        }
        out.extend(s.flush());
        let ratio = input.len() as f32 / out.len() as f32;
        assert!((ratio - 1.25).abs() < 0.03, "rapporto {ratio}");
        assert!((pitch(&out[1000..out.len() - 1000]) - 180.0).abs() < 4.0, "altezza {}", pitch(&out));
    }

    #[test]
    fn at_speed_one_the_voice_passes_untouched() {
        let input = tone(5000, 200.0);
        let mut s = Stretch::new(1.0);
        assert_eq!(s.push(&input), input);
        assert!(s.flush().is_empty());
    }

    #[test]
    fn the_room_is_quiet_and_typing_is_louder_but_under_the_voice_threshold() {
        let mut a = Ambience::default();
        let room: Vec<i16> = (0..50).flat_map(|_| a.frame(960, false)).collect();
        let typing: Vec<i16> = (0..50).flat_map(|_| a.frame(960, true)).collect();
        let db = |x: &[i16]| super::super::pcm::level_db(x);
        assert!(db(&room) < -50.0 && db(&room) > -70.0, "stanza {}", db(&room));
        assert!(db(&typing) > db(&room), "tasti {} stanza {}", db(&typing), db(&room));
        assert!(typing.iter().map(|s| s.unsigned_abs()).max().unwrap() < 2000);
    }

    #[test]
    fn what_whisper_writes_over_music_is_not_speech() {
        assert!(whisper_noise(" Grazie a tutti."));
        assert!(whisper_noise("Grazie."));
        assert!(whisper_noise("Sottotitoli creati dalla comunità Amara.org"));
        assert!(!whisper_noise("Basta così, grazie."));
        assert!(!whisper_noise("Aspetta."));
    }

    #[test]
    fn his_own_voice_back_from_the_phone_is_an_echo_a_new_word_is_not() {
        let said = "Ti stavo dicendo che oggi il meteo è stato molto variabile";
        assert!(echo_of(said, "il meteo è stato molto variabile"));
        assert!(!echo_of(said, "Aspetta, basta"));
        assert!(!echo_of(said, "no"));
    }

    #[test]
    fn a_short_phrase_heard_as_another_language_is_misheard() {
        assert!(misheard("cadê?", "ah ho capito"));
        assert!(misheard("So, ich kann so gerne", "sì, io posso farlo volentieri"));
        assert!(misheard("기다려.", "aspetta"));
        assert!(misheard("", "dimmi una barzelletta"));
        assert!(!misheard("Dimmi una barzelletta.", "Dimmi una barzelletta."));
        assert!(!misheard("Quanto fa 17 * 23?", "Quanto fa 17 per 23?"));
        assert!(!misheard("Mi senti bene?", "mi senti bene"));
        assert!(!misheard("Aha.", ""));
    }
}
