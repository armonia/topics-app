// Minore 6 (13/11): 358 profili `wall-<porta>.sb` nella cartella del servizio, 232 più vecchi di un giorno. wall.mjs ne
// scrive uno a turno e nessuno lo toglieva. Vivo = c'è ancora il ponte del suo turno (`gh/send-<porta>.url`).
use jarvis_channels::engine::sweep_wall_profiles;
use std::fs;

#[test]
fn orphan_wall_profiles_go_and_the_live_one_stays() {
    let home = std::env::temp_dir().join(format!("jc-muro-profili-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    fs::create_dir_all(home.join("gh")).unwrap();
    // .mark and .decoy: the files by which the end of a turn finds its processes (wall_reap); a dead turn's go too
    for f in ["wall.sb", "gh.sb", "wall-41001.sb", "wall-41001.mark", "wall-41001.decoy", "wall-41002.sb", "wall-41002.mark", "wall-41002.decoy", "wall-41003.sb.777.tmp", "wall-note.txt", "channels.sqlite"] {
        fs::write(home.join(f), "x").unwrap();
    }
    // il turno della porta 41001 è ancora in corso: il suo ponte tiene il file di invio
    fs::write(home.join("gh").join("send-41001.url"), "http://127.0.0.1:1/x").unwrap();
    assert_eq!(sweep_wall_profiles(&home), 2);
    let mut left: Vec<String> = fs::read_dir(&home).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != "gh").collect();
    left.sort();
    assert_eq!(left, ["channels.sqlite", "gh.sb", "wall-41001.decoy", "wall-41001.mark", "wall-41001.sb", "wall-note.txt", "wall.sb"]);
    // ripetuta non toglie altro
    assert_eq!(sweep_wall_profiles(&home), 0);
    let _ = fs::remove_dir_all(&home);
}
