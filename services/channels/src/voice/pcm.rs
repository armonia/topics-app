//! L'audio di una chiamata, senza dipendenze: WhatsApp parla a 16 kHz in fotogrammi da 60 ms (960 campioni),
//! Gemini Live ascolta a 16 kHz e risponde a 24 kHz. Qui stanno il cambio di frequenza, la coda di ciò che Jarvis
//! deve ancora dire e il rilevatore di voce che decide cosa mandare a Gemini (si paga ogni secondo che gli arriva).

/// Campioni di un fotogramma WhatsApp: 60 ms a 16 kHz. Un fotogramma di un'altra lunghezza la libreria lo butta.
pub const FRAME: usize = 960;
pub const FRAME_MS: u64 = 60;

pub fn i16_from_le(bytes: &[u8]) -> Vec<i16> {
    bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
}

pub fn i16_to_le(samples: &[i16]) -> Vec<u8> {
    samples.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// Da 24 a 16 kHz: il rapporto è esatto (3:2), quindi bastano due filtri fissi, uno per l'uscita che cade su un
/// campione d'ingresso e uno per quella che cade a metà fra due. Il passa-basso (sinc con finestra di Blackman,
/// taglio a 7 kHz) toglie ciò che sopra gli 8 kHz tornerebbe indietro come fischio.
pub struct Resampler {
    // i due filtri, ciascuno di TAPS coefficienti
    phases: [Vec<f32>; 2],
    // gli ultimi campioni d'ingresso, per i fotogrammi che arrivano a pezzi
    hist: Vec<f32>,
    // posizione del prossimo campione d'uscita, in mezzi campioni d'ingresso dall'inizio di `hist`
    pos: usize,
}

const TAPS: usize = 32;

impl Default for Resampler {
    fn default() -> Self {
        Self::new()
    }
}

impl Resampler {
    pub fn new() -> Self {
        let cut = 7000.0 / 24000.0;
        let half = TAPS as f32 / 2.0;
        let kernel = |x: f32| {
            // x in campioni d'ingresso dal centro del filtro
            let sinc = if x.abs() < 1e-6 { 2.0 * cut } else { (2.0 * std::f32::consts::PI * cut * x).sin() / (std::f32::consts::PI * x) };
            let n = (x + half) / (2.0 * half);
            let w = 0.42 - 0.5 * (2.0 * std::f32::consts::PI * n).cos() + 0.08 * (4.0 * std::f32::consts::PI * n).cos();
            if (0.0..=1.0).contains(&n) { sinc * w } else { 0.0 }
        };
        let build = |offset: f32| {
            let mut k: Vec<f32> = (0..TAPS).map(|i| kernel(i as f32 - half + 1.0 - offset)).collect();
            let sum: f32 = k.iter().sum();
            k.iter_mut().for_each(|c| *c /= sum);
            k
        };
        Self { phases: [build(0.0), build(0.5)], hist: vec![0.0; TAPS], pos: 2 * TAPS }
    }

    /// Campioni a 24 kHz in, campioni a 16 kHz out (2 ogni 3, contando anche i pezzi precedenti).
    pub fn push(&mut self, input: &[i16]) -> Vec<i16> {
        self.hist.extend(input.iter().map(|&s| s as f32));
        let mut out = Vec::with_capacity(input.len() * 2 / 3 + 2);
        // l'uscita k cade a 1,5·k campioni d'ingresso: in mezzi campioni avanza di 3
        while self.pos / 2 < self.hist.len() {
            let (base, phase) = (self.pos / 2, self.pos % 2);
            let start = base + 1 - TAPS;
            let acc: f32 = self.phases[phase].iter().zip(&self.hist[start..=base]).map(|(c, s)| c * s).sum();
            out.push(acc.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16);
            self.pos += 3;
        }
        // si tengono solo i campioni che servono ancora al filtro
        let keep_from = (self.pos / 2).saturating_sub(TAPS - 1).min(self.hist.len());
        self.hist.drain(..keep_from);
        self.pos -= 2 * keep_from;
        out
    }
}

/// I fotogrammi dell'altro arrivano lunghi quanto decide il suo telefono (40 ms nella chiamata del 10/11, non i 60 della
/// libreria): qui si rifanno da 960, perché il rilevatore di voce, le soglie e la registrazione contano fotogrammi da
/// 60 ms. Con 40 ms l'interruzione scattava a 160 ms e la registrazione perdeva un terzo della voce.
#[derive(Default)]
pub struct Rechunk {
    buf: Vec<i16>,
}

impl Rechunk {
    pub fn push(&mut self, f: &[i16]) -> Vec<Vec<i16>> {
        self.buf.extend_from_slice(f);
        let mut out = vec![];
        while self.buf.len() >= FRAME {
            out.push(self.buf.drain(..FRAME).collect());
        }
        out
    }
}

/// Ciò che Jarvis deve ancora dire, a 16 kHz: un fotogramma ogni 60 ms all'orologio della chiamata. Gemini genera
/// 3-5 volte più in fretta del tempo reale, quindi la coda si riempie prima di quanto si svuoti; solo un'interruzione
/// la vuota.
#[derive(Default)]
pub struct Playout {
    queue: std::collections::VecDeque<i16>,
    // il turno di Gemini è finito: l'ultimo pezzo, anche corto, parte riempito di silenzio
    pub turn_done: bool,
}

impl Playout {
    pub fn push(&mut self, samples: &[i16]) {
        self.turn_done = false;
        self.queue.extend(samples);
    }

    pub fn clear(&mut self) -> usize {
        let n = self.queue.len();
        self.queue.clear();
        n
    }

    pub fn is_playing(&self) -> bool {
        !self.queue.is_empty()
    }

    pub fn queued_ms(&self) -> u64 {
        self.queue.len() as u64 * 1000 / 16000
    }

    /// Il prossimo fotogramma da mandare; None = silenzio. Un pezzo più corto di un fotogramma aspetta il resto,
    /// finché il turno non è finito.
    pub fn next_frame(&mut self) -> Option<Vec<i16>> {
        if self.queue.len() >= FRAME || (self.turn_done && !self.queue.is_empty()) {
            let n = self.queue.len().min(FRAME);
            let mut f: Vec<i16> = self.queue.drain(..n).collect();
            f.resize(FRAME, 0);
            return Some(f);
        }
        None
    }
}

/// Livello di un fotogramma in dB rispetto al fondo scala (silenzio digitale = -100).
pub fn level_db(frame: &[i16]) -> f32 {
    if frame.is_empty() {
        return -100.0;
    }
    let mean = frame.iter().map(|&s| (s as f64) * (s as f64)).sum::<f64>() / frame.len() as f64;
    let rms = mean.sqrt() / 32768.0;
    if rms <= 1e-5 { -100.0 } else { (20.0 * rms.log10()) as f32 }
}

/// Cosa fare del fotogramma appena arrivato da chi chiama.
#[derive(Debug, PartialEq)]
pub enum Gate {
    /// niente da mandare a Gemini
    Closed,
    /// mandare questi fotogrammi (all'apertura anche i 300 ms prima, dove sta l'attacco della parola)
    Send(Vec<Vec<i16>>),
    /// la frase è finita: mandato l'ultimo pezzo di coda, si dice a Gemini che il microfono tace (`audioStreamEnd`)
    End(Vec<i16>),
}

/// Il rilevatore di voce sul telefono di chi chiama. Gemini fa pagare ogni secondo d'audio che riceve, e ogni turno
/// ripaga tutto il contesto: il silenzio di una chiamata non gli si manda. Voce = almeno 12 dB sopra il fondo e sopra
/// -48 dBFS. Il fondo è il fotogramma più basso degli ultimi 3 s: fra una parola e l'altra la voce scende al rumore
/// della stanza, un ventilatore invece non scende mai, e diventa il fondo. Dopo l'ultima voce si manda ancora 1 s,
/// che serve alla VAD di Gemini per chiudere il turno da sé.
pub struct Vad {
    levels: std::collections::VecDeque<f32>,
    pre: std::collections::VecDeque<Vec<i16>>,
    open: bool,
    // fotogrammi senza voce di fila, a porta aperta
    quiet: u32,
    // fotogrammi con voce di fila: dicono che l'altro sta parlando
    pub voiced_run: u32,
}

const PRE_FRAMES: usize = 5; // 300 ms
const HANG_FRAMES: u32 = 17; // ~1 s
const FLOOR_FRAMES: usize = 50; // 3 s
const OVER_FLOOR_DB: f32 = 12.0;
const MIN_VOICE_DB: f32 = -48.0;
/// Interrompere Jarvis vuole una voce vera, non la sua eco. Il telefono manda zeri fra le parole (fondo -100 dB), quindi
/// la soglia relativa al fondo non filtra niente: nelle chiamate dell'11-12/11 le interruzioni a vuoto stavano fra -47 e
/// -35 dBFS (eco di Jarvis rimandata dal telefono, rumore), quelle vere del proprietario fra -26 e -8. Si guarda l'energia media
/// degli ultimi fotogrammi, non ciascuno: fra due sillabe la voce vera scende anche a -44 per un fotogramma.
pub const BARGE_MIN_DB: f32 = -30.0;

impl Default for Vad {
    fn default() -> Self {
        Self::new()
    }
}

impl Vad {
    pub fn new() -> Self {
        // all'inizio il fondo è quello di un telefono in una stanza quieta: un «pronto?» detto subito apre
        Self { levels: std::iter::repeat_n(-60.0, FLOOR_FRAMES).collect(), pre: Default::default(), open: false, quiet: 0, voiced_run: 0 }
    }

    /// La porta è aperta: chi chiama sta parlando (o ha appena finito, nel secondo di coda).
    pub fn is_open(&self) -> bool {
        self.open
    }

    fn floor(&self) -> f32 {
        self.levels.iter().copied().fold(f32::INFINITY, f32::min)
    }

    /// (livello dell'ultimo fotogramma, fondo) in dBFS: nel registro di un'interruzione distinguono una voce vera da
    /// un'eco di Jarvis rimandata dal telefono, che arriva più bassa.
    pub fn levels_db(&self) -> (f32, f32) {
        (self.levels.back().copied().unwrap_or(-90.0), self.floor())
    }

    /// Chiude la porta senza dimenticare il fondo: la voce sentita prima del saluto non va a Gemini, e la sua coda
    /// (un secondo) non deve arrivarci dopo come mezza frase seguita da una fine del parlato.
    pub fn close_gate(&mut self) {
        self.open = false;
        self.quiet = 0;
        self.voiced_run = 0;
        self.pre.clear();
    }

    /// Chi chiama parla sopra Jarvis davvero: `n` fotogrammi di voce di fila, con energia media sopra BARGE_MIN_DB.
    pub fn barges(&self, n: u32) -> bool {
        if n == 0 || self.voiced_run < n {
            return false;
        }
        let last = self.levels.iter().rev().take(n as usize);
        let power = last.map(|db| 10f64.powf(*db as f64 / 10.0)).sum::<f64>() / n as f64;
        10.0 * power.log10() > BARGE_MIN_DB as f64
    }

    /// fotogrammi di silenzio dall'ultima voce, a gate aperto
    pub fn quiet(&self) -> u32 {
        self.quiet
    }

    pub fn push(&mut self, frame: Vec<i16>) -> Gate {
        let db = level_db(&frame);
        self.levels.pop_front();
        self.levels.push_back(db);
        let voice = db > MIN_VOICE_DB && db > self.floor() + OVER_FLOOR_DB;
        self.voiced_run = if voice { self.voiced_run + 1 } else { 0 };
        if !self.open {
            if voice {
                self.open = true;
                self.quiet = 0;
                let mut out: Vec<Vec<i16>> = self.pre.drain(..).collect();
                out.push(frame);
                return Gate::Send(out);
            }
            self.pre.push_back(frame);
            if self.pre.len() > PRE_FRAMES {
                self.pre.pop_front();
            }
            return Gate::Closed;
        }
        self.quiet = if voice { 0 } else { self.quiet + 1 };
        if self.quiet >= HANG_FRAMES {
            self.open = false;
            self.quiet = 0;
            return Gate::End(frame);
        }
        Gate::Send(vec![frame])
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn an_echo_under_the_barge_level_is_voice_but_does_not_interrupt() {
        let frame = |db: f32| {
            let amp = 32768.0 * 10f32.powf(db / 20.0) * std::f32::consts::SQRT_2;
            (0..FRAME).map(|i| ((i as f32 * 0.2).sin() * amp) as i16).collect::<Vec<i16>>()
        };
        let mut v = Vad::new();
        // l'eco vista nel registro: voce per il rilevatore, ma non un'interruzione
        for db in [-40.0, -38.0, -35.0, -47.0, -42.0] {
            v.push(frame(db));
        }
        assert!(v.voiced_run >= 4);
        assert!(!v.barges(4));
        // «Aspetta, un'...» detto da Alice: c'è un calo a -44 fra le sillabe, e interrompe lo stesso
        let mut v = Vad::new();
        for db in [-13.0, -20.0, -44.0, -15.0] {
            v.push(frame(db));
        }
        assert!(v.barges(4));
    }

    use super::*;

    #[test]
    fn frames_of_any_length_come_out_as_60_ms_frames_without_losing_samples() {
        let mut r = Rechunk::default();
        let mut out = vec![];
        for k in 0..6 {
            out.extend(r.push(&vec![k as i16; 640]));
        }
        // 6 × 640 = 3840 = 4 × 960
        assert_eq!(out.len(), 4);
        assert!(out.iter().all(|f| f.len() == FRAME));
        assert_eq!(out.concat(), (0..6).flat_map(|k| vec![k as i16; 640]).collect::<Vec<_>>());
        assert!(r.push(&[1; 100]).is_empty());
    }

    fn tone(freq: f32, rate: f32, n: usize, amp: f32) -> Vec<i16> {
        (0..n).map(|i| (amp * (2.0 * std::f32::consts::PI * freq * i as f32 / rate).sin()) as i16).collect()
    }

    fn rms(x: &[i16]) -> f32 {
        (x.iter().map(|&s| (s as f32).powi(2)).sum::<f32>() / x.len() as f32).sqrt()
    }

    #[test]
    fn resampling_keeps_two_samples_out_of_three_across_any_chunking() {
        let input = tone(440.0, 24000.0, 24000, 8000.0);
        let mut one = Resampler::new();
        let whole = one.push(&input);
        let mut pieces = Resampler::new();
        let mut split = vec![];
        for c in input.chunks(337) {
            split.extend(pieces.push(c));
        }
        assert_eq!(whole.len(), 16000);
        assert_eq!(whole, split, "il risultato non dipende da come arrivano i pezzi");
    }

    #[test]
    fn speech_band_passes_and_what_would_alias_is_cut() {
        // 1 kHz passa quasi intatto (nel mezzo, lontano dall'attacco del filtro)
        let mut r = Resampler::new();
        let out = r.push(&tone(1000.0, 24000.0, 24000, 8000.0));
        let gain = rms(&out[1000..15000]) / (8000.0 / 2f32.sqrt());
        assert!((0.97..1.03).contains(&gain), "guadagno a 1 kHz: {gain}");
        // la frequenza resta 1 kHz: 2000 passaggi per lo zero in un secondo
        let crossings = out[..16000].windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
        assert!((1990..=2010).contains(&crossings), "passaggi per lo zero: {crossings}");
        // 11 kHz a 16 kHz diventerebbe un fischio a 5 kHz: deve sparire (almeno -40 dB)
        let mut r = Resampler::new();
        let out = r.push(&tone(11000.0, 24000.0, 24000, 8000.0));
        let att = 20.0 * (rms(&out[1000..15000]) / (8000.0 / 2f32.sqrt())).log10();
        assert!(att < -40.0, "attenuazione a 11 kHz: {att} dB");
    }

    #[test]
    fn playout_sends_whole_frames_and_pads_only_the_last_piece() {
        let mut p = Playout::default();
        p.push(&vec![1; FRAME + 100]);
        assert_eq!(p.next_frame().map(|f| f.len()), Some(FRAME));
        assert_eq!(p.next_frame(), None, "100 campioni aspettano il resto della risposta");
        p.turn_done = true;
        let last = p.next_frame().unwrap();
        assert_eq!((last.len(), last[99], last[100]), (FRAME, 1, 0));
        assert!(!p.is_playing());
        p.push(&[5; 10]);
        assert!(!p.turn_done, "un pezzo nuovo riapre il turno");
        assert_eq!(p.clear(), 10);
    }

    fn noise(amp: i16, seed: &mut u32) -> Vec<i16> {
        (0..FRAME)
            .map(|_| {
                *seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                ((*seed >> 16) as i16 % amp.max(1)) as i16
            })
            .collect()
    }

    #[test]
    fn silence_of_the_room_never_reaches_gemini_and_a_phrase_does_with_its_attack() {
        let mut v = Vad::new();
        let mut seed = 7;
        // 3 s di stanza (rumore a circa -55 dBFS)
        for _ in 0..50 {
            assert_eq!(v.push(noise(100, &mut seed)), Gate::Closed);
        }
        // la voce apre: escono i 300 ms prima più il fotogramma
        let Gate::Send(first) = v.push(tone(300.0, 16000.0, FRAME, 6000.0)) else { panic!("la voce non apre") };
        assert_eq!(first.len(), PRE_FRAMES + 1);
        for _ in 0..10 {
            assert!(matches!(v.push(tone(300.0, 16000.0, FRAME, 6000.0)), Gate::Send(f) if f.len() == 1));
        }
        // dopo la frase, ~1 s di coda e poi la chiusura, una volta sola
        let mut sent = 0;
        let mut ended = 0;
        for _ in 0..40 {
            match v.push(noise(100, &mut seed)) {
                Gate::Send(_) => sent += 1,
                Gate::End(_) => ended += 1,
                Gate::Closed => {}
            }
        }
        assert_eq!((sent, ended), (HANG_FRAMES as usize - 1, 1));
    }

    #[test]
    fn a_noisy_room_becomes_the_floor_and_stops_opening_the_gate() {
        let mut v = Vad::new();
        let mut seed = 3;
        // un ventilatore forte (circa -25 dBFS): all'inizio apre, finché i 3 s del fondo non lo imparano
        let (mut opens, mut open) = (0, false);
        for _ in 0..300 {
            match v.push(noise(3000, &mut seed)) {
                Gate::Send(_) if !open => {
                    opens += 1;
                    open = true;
                }
                Gate::Send(_) => {}
                _ => open = false,
            }
        }
        assert_eq!((opens, open), (1, false), "il rumore costante deve aprire al più una volta e poi chiudere");
        assert!(matches!(v.push(tone(300.0, 16000.0, FRAME, 25000.0)), Gate::Send(_)), "la voce forte apre ancora");
    }
}
