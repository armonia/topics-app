//! What a person's one-time yes may lift among the fixed refusals of a CLI's shell
//! (AGENT-PERMIT-01), read by both parsers.
#![cfg(unix)]

use serde_json::json;
use topics_server_native_agent::guard::review::{fixed_refusal, lift, Chat, ReviewRequest};
use topics_server_native_agent::guard::Lift;

const PRODUCTION: &str = "/prod/topics";

fn lifts(command: &str) -> Lift {
    let request = ReviewRequest {
        tool_name: "Bash".into(),
        input: json!({ "command": command }),
        cwd: Some("/work/p".into()),
        // With a checkout to guard, a git command in a folder that is not there is refused at every level.
        production_root: command.contains(PRODUCTION).then(|| PRODUCTION.into()),
        ..ReviewRequest::default()
    };
    assert!(fixed_refusal(&request, Chat { free: false, reviewed: true }).is_some(), "not refused to begin with: {command}");
    lift(&request)
}

/// @covers AGENT-PERMIT-01
#[test]
fn a_yes_lifts_the_one_thing_it_was_asked_for() {
    for command in ["rm -rf /opt/data/old", "find /opt/shots /opt/clips -name '*.png' -delete", "git -C /opt/work reset --hard HEAD~1", "git -C /opt/work push --force origin main", "git -C /opt/work push origin :old"] {
        assert_eq!(lifts(command), Lift::ByPerson, "{command}");
    }
    // A CLI declares no folder: the one of git has to be on the line.
    for command in ["git reset --hard HEAD~1", "git push --force origin main", "git push origin :old", "git branch -D old", "cd /opt/work && git reset --hard", "rm -rf /opt/x/y; git reset --hard", "cd /opt/x && rm -rf y"] {
        assert_eq!(lifts(command), Lift::Never, "{command}");
    }
}

/// @covers AGENT-PERMIT-01
#[test]
fn a_yes_holds_only_while_every_folder_is_where_it_is_written() {
    let base = std::path::PathBuf::from(format!("/var/tmp/otp-native-links-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    for folder in ["real/inside", "other/inside"] {
        std::fs::create_dir_all(base.join(folder)).unwrap();
    }
    let at = base.to_string_lossy().into_owned();
    let on = [format!("rm -rf {at}/real/inside"), format!("rm -rf {at}/real/"), format!("rm -rf {at}/real/*"), format!("git -C {at}/real reset --hard")];
    for command in &on {
        assert_eq!(lifts(command), Lift::ByPerson, "{command}");
    }
    // Between the click and the run the folder becomes a link.
    std::fs::rename(base.join("real"), base.join("moved")).unwrap();
    std::os::unix::fs::symlink(base.join("other"), base.join("real")).unwrap();
    for command in &on {
        assert_eq!(lifts(command), Lift::Never, "{command}");
    }
    std::fs::remove_dir_all(&base).unwrap();
}

/// @covers AGENT-PERMIT-01
#[test]
fn a_folder_the_command_moves_or_links_first_is_not_lifted() {
    for command in [
        "mv /opt/a/x /opt/b/y && rm -rf /opt/b/y",
        "mv /opt/a/x /opt/b/; rm -rf /opt/b/x",
        "mv /opt/a /opt/b/y\nrm -rf /opt/b/*",
        "ln -s /opt/a/x /opt/b/l && rm -rf /opt/b/l/",
        "ln -sfn /opt/a/x /opt/b/l; rm -rf /opt/b/l/inside",
        "ln -s /opt/a/x /opt/b/l; find /opt/b/l/ -delete",
        "sh -c 'mv /opt/a/x /opt/b/y; rm -rf /opt/b/y'",
    ] {
        assert_eq!(lifts(command), Lift::Never, "{command}");
    }
}

/// @covers AGENT-PERMIT-01
#[test]
fn a_yes_reaches_whole_paths_on_another_machine_and_nothing_near_its_root() {
    for command in ["ssh host 'rm -r /srv/a/one /srv/a/two /srv/a/three /srv/a/four'", "ssh host rm -r /srv/a/one /srv/a/two /srv/a/three /srv/a/four", "ssh host 'rm -rf /srv/a/*'"] {
        assert_eq!(lifts(command), Lift::ByPerson, "{command}");
    }
    for there in ["/", "/root", "/srv", "/srv/*", "/home/user", "/home/user/*", "/Users/someone", "relative", "~/x", "$HOME", "/srv/a/../.."] {
        for command in [format!("ssh host 'rm -rf {there}'"), format!("ssh host 'rm -rf /srv/a/one; rm -rf {there}'"), format!("ssh host 'rm -rf {there} /srv/a/one'")] {
            assert_eq!(lifts(&command), Lift::Never, "{command}");
        }
    }
    for command in [
        "ssh host ssh other rm -rf /srv/a/one", "echo 'rm -rf /srv/a/one' | ssh host", "ssh -o ProxyCommand='touch /x/y' host 'rm -rf /srv/a/one'", "ssh host 'rm -rf /srv/a/one'; rm -rf ~", "ssh host 'rm -rf /srv/a/one'; ls", "bash -c \"ssh host 'rm -rf /srv/a/one'\"", "ssh localhost 'rm -rf /prod/topics/data'", "ssh localhost 'rm -rf /PROD'", "ssh host 'rm -rf /srv/a/one; rm -rf \"/srv'",
    ] {
        assert_eq!(lifts(command), Lift::Never, "{command}");
    }
}

/// @covers AGENT-PERMIT-01
#[test]
fn no_yes_reaches_the_root_the_home_the_production_checkout_or_what_nobody_can_read() {
    let home = std::env::var("HOME").unwrap();
    let beyond = [
        "rm -rf /".to_string(),
        "rm -rf /*".into(),
        "rm -rf ~".into(),
        format!("rm -rf {home}"),
        format!("rm -rf {home}/*"),
        format!("find {home} -delete"),
        format!("rm -rf {PRODUCTION}"),
        format!("rm -rf {PRODUCTION}/data"),
        "rm -rf old".into(),
        "rm -rf $DIR".into(),
        "cat list | xargs rm -rf".into(),
        "$CMD -rf /opt/x".into(),
        "echo x > /dev/disk0".into(),
    ];
    for command in &beyond {
        assert_eq!(lifts(command), Lift::Never, "{command}");
        for first in ["git reset --hard", "git push --force origin x", "rm -rf /opt/data/old", "find /opt/old -delete"] {
            for both in [format!("{first}; {command}"), format!("{command}\n{first}"), format!("{first}; bash -c '{command}'")] {
                assert_ne!(lifts(&both), Lift::ByPerson, "{both}");
            }
        }
    }
    for command in ["pkill -f foo -P 1; rm -rf /opt/x", "rm -rf /opt/x; pkill -f foo -P 1", "rm -rf /opt/x; git -C /prod/topics checkout main"] {
        assert_eq!(lifts(command), Lift::OtherRule, "{command}");
    }
}
