//! Checks the mute of a browser pane (browser_audio.rs) on real WebKit pages,
//! with the pane commands of the app. One page per way of making a sound:
//! `<audio>`, `<video>`, Web Audio, and a frame of another origin that does the
//! same. For each, opened as an agent opens it:
//!   - nothing reaches the output, though WebKit says the page is playing;
//!   - still nothing after a reload, a navigation, and with the view hidden;
//!   - once the person turns the sound on, it does reach the output;
//!   - muted again, it stops.
//! And a page nobody asked to mute plays as before, and a popup of a muted page
//! is muted too.
//!
//! IT PLAYS REAL SOUND, so it wants the output to be a loopback device: the
//! command in `PANE_AUDIO_LEVEL_CMD` records it and prints the peak in dBFS.
//! Without it nothing is run. Never takes the focus. Exit 0 = all of it.
#[cfg(target_os = "macos")]
fn main() {
    use app_lib::pane_checks as panes;
    use std::io::{Read, Write};
    use std::time::Duration;

    let Ok(level_cmd) = std::env::var("PANE_AUDIO_LEVEL_CMD") else {
        eprintln!("PANE_AUDIO_LEVEL_CMD is not set: this check plays sound, run it where the output is a loopback");
        std::process::exit(2);
    };

    let server = std::net::TcpListener::bind("127.0.0.1:0").expect("a loopback port");
    let port = server.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let tone = tone();
        for mut stream in server.incoming().flatten() {
            let tone = tone.clone();
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                if path.starts_with("/tone.wav") {
                    // AVFoundation asks for the file in ranges and refuses a server without them.
                    let range = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("range: bytes=").map(str::to_string));
                    let (from, to) = range
                        .and_then(|r| {
                            let (a, b) = r.trim().split_once('-')?;
                            Some((a.parse::<usize>().ok()?, b.parse::<usize>().unwrap_or(tone.len() - 1).min(tone.len() - 1)))
                        })
                        .unwrap_or((0, tone.len() - 1));
                    let _ = write!(
                        stream,
                        "HTTP/1.1 206 Partial Content\r\ncontent-type: audio/wav\r\naccept-ranges: bytes\r\ncontent-range: bytes {from}-{to}/{}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        tone.len(),
                        to - from + 1
                    );
                    let _ = stream.write_all(&tone[from..=to]);
                    return;
                }
                let web_audio = "<script>const c=new AudioContext(),o=c.createOscillator(),g=c.createGain();g.gain.value=.5;o.connect(g).connect(c.destination);o.start();c.resume()</script>";
                let body = match path.trim_start_matches('/').split('?').next().unwrap_or("") {
                    "audio" => "<audio autoplay loop src=/tone.wav></audio>".to_string(),
                    "video" => "<video autoplay loop playsinline src=/tone.wav></video>".to_string(),
                    "webaudio" => web_audio.to_string(),
                    "frame" => format!("<iframe allow=autoplay src=http://127.0.0.1:{port}/webaudio></iframe>"),
                    _ => "silent".to_string(),
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncache-control: no-store\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            });
        }
    });

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.audio-check".into();
    tauri::Builder::default()
        .setup(move |app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            // Beyond any screen, and never focused.
            tauri::window::WindowBuilder::new(app, "main").inner_size(500.0, 400.0).position(-20000.0, -20000.0).focused(false).build()?;
            let app = app.handle().clone();
            std::thread::spawn(move || {
                let mut ok = true;
                let mut check = |what: String, good: bool, got: String| {
                    println!("{} {what}: {got}", if good { "ok " } else { "RED" });
                    ok &= good;
                };
                let pause = |ms: u64| std::thread::sleep(Duration::from_millis(ms));
                let level = || -> f64 {
                    let out = std::process::Command::new("bash").args(["-c", &level_cmd]).output().expect("the level command");
                    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    text.parse().unwrap_or_else(|_| panic!("the level command said {text:?}: {}", String::from_utf8_lossy(&out.stderr)))
                };
                // 16-bit silence reads -91 dBFS.
                let silent = |db: f64| db < -80.0;
                let loud = |db: f64| db > -40.0;
                let wait_for = |id: &str, want: (bool, bool, bool)| {
                    for _ in 0..150 {
                        if panes::sound(id) == Some(want) {
                            break;
                        }
                        pause(100);
                    }
                    panes::sound(id)
                };
                // The first sound of all wakes the output, which takes longer than a measure;
                // from then on one that is late is a fault.
                let mut patience = Duration::from_secs(10);
                let mut listen = || {
                    let until = std::time::Instant::now() + std::mem::replace(&mut patience, Duration::from_secs(3));
                    loop {
                        let db = level();
                        if loud(db) || std::time::Instant::now() > until {
                            break db;
                        }
                    }
                };
                const UNHEARD: (bool, bool, bool) = (true, true, true);
                const HEARD: (bool, bool, bool) = (false, true, false);
                // On the hosted Mac a media element is now and then left «playing» at 0 s: the engine reports
                // sound, nothing comes out, muted or not. So a measure counts only once the element advances,
                // and one that stands still is started again. Web Audio has no such time and has never stuck.
                let advances = |id: &str, what: &str| -> bool {
                    if what != "audio" && what != "video" {
                        return true;
                    }
                    let time = || panes::eval(&app, id, "String(document.querySelector('audio,video')?.currentTime)");
                    for _ in 0..4 {
                        let from = time();
                        pause(400);
                        if time() != from {
                            return true;
                        }
                        println!(".. {what} stands still at {from}: started again");
                        panes::eval(&app, id, "(()=>{const m=document.querySelector('audio,video');if(m){m.pause();m.play()}return 'ok'})()");
                        pause(600);
                    }
                    false
                };

                let at_rest = level();
                check("the output is silent before anything plays".into(), silent(at_rest), format!("{at_rest} dBFS"));

                for what in ["audio", "video", "webaudio", "frame"] {
                    let id = format!("chat-{what}");
                    let page = format!("http://localhost:{port}/{what}");
                    panes::open_muted(&app, &id, &page).expect("the pane");
                    let mut quiet = |when: &str| {
                        let state = wait_for(&id, UNHEARD);
                        let moves = advances(&id, what);
                        let db = level();
                        check(format!("{what}, {when}: plays, and is not heard"), moves && state == Some(UNHEARD) && silent(db), format!("{state:?} {db} dBFS, advancing: {moves}"));
                    };
                    quiet("just opened by an agent");
                    panes::reload(&app, &id).expect("reload");
                    pause(2000);
                    quiet("after a reload");
                    panes::navigate(&app, &id, &format!("{page}?again")).expect("navigate");
                    pause(2000);
                    quiet("after a navigation");
                    panes::set_visible(&app, &id, false).expect("hide");
                    pause(500);
                    quiet("with its view hidden");
                    panes::set_visible(&app, &id, true).expect("show");
                    panes::set_muted(&app, &id, false).expect("sound on");
                    let state = wait_for(&id, HEARD);
                    let db = listen();
                    check(format!("{what}, sound turned on: heard"), state == Some(HEARD) && loud(db), format!("{state:?} {db} dBFS"));
                    panes::set_muted(&app, &id, true).expect("sound off");
                    pause(300);
                    let db = level();
                    check(format!("{what}, muted again"), silent(db), format!("{db} dBFS"));
                    if what == "webaudio" {
                        panes::navigate(&app, &id, &format!("http://localhost:{port}/silent")).expect("navigate");
                        let state = wait_for(&id, (true, false, false));
                        check("a silent page after it carries no attempt".into(), state == Some((true, false, false)), format!("{state:?}"));
                    }
                    panes::close(&app, &id).expect("close");
                    pause(500);
                    check(format!("{what}, closed: nothing left"), panes::sound(&id).is_none(), format!("{:?}", panes::sound(&id)));
                }

                panes::open_muted(&app, "chat-popup", &format!("http://localhost:{port}/silent")).expect("the pane");
                pause(2000);
                let opened = panes::eval(&app, "chat-popup", "window.open('/webaudio','p','width=300,height=200') ? 'open' : 'blocked'");
                check("a page opens a popup".into(), opened == "open", opened);
                pause(3000);
                let db = level();
                check("the popup of a muted page is not heard".into(), silent(db), format!("{db} dBFS"));
                panes::set_muted(&app, "chat-popup", false).expect("sound on");
                let db = listen();
                check("and is, once its page's sound is on".into(), loud(db), format!("{db} dBFS"));
                panes::set_muted(&app, "chat-popup", true).expect("sound off");

                panes::open(&app, "new-person", &format!("http://localhost:{port}/webaudio")).expect("the pane");
                let state = wait_for("new-person", HEARD);
                let db = listen();
                check("a page of the person plays as before".into(), state == Some(HEARD) && loud(db), format!("{state:?} {db} dBFS"));

                println!("{}", if ok { "all good" } else { "something is red" });
                std::process::exit(i32::from(!ok));
            });
            Ok(())
        })
        .run(context)
        .expect("the check app");
}

/// Two seconds of 440 Hz at half scale, 16-bit mono.
#[cfg(target_os = "macos")]
fn tone() -> Vec<u8> {
    const RATE: u32 = 44_100;
    let samples: Vec<u8> = (0..RATE * 2)
        .flat_map(|i| (((i as f64 * 440.0 * std::f64::consts::TAU / RATE as f64).sin() * 16_384.0) as i16).to_le_bytes())
        .collect();
    let mut wav = Vec::with_capacity(44 + samples.len());
    wav.extend(b"RIFF");
    wav.extend((36 + samples.len() as u32).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(1u16.to_le_bytes());
    wav.extend(RATE.to_le_bytes());
    wav.extend((RATE * 2).to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend((samples.len() as u32).to_le_bytes());
    wav.extend(samples);
    wav
}

#[cfg(not(target_os = "macos"))]
fn main() {}
