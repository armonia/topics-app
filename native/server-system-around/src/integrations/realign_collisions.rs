//! `server/services/realign-collisions.ts`: a spec id or a migration number
//! taken twice, found before the push. The two rules belong to the scripts and
//! to `shared/`: [`super::ports::CollisionRules`].

use super::jsx;
use super::ports::{CollisionRules, Git, SpecDoc};

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').filter(|l| !jsx::trim(l).is_empty())
}

pub fn spec_id_collision(git: &dyn Git, rules: &dyn CollisionRules, cwd: &str, reference: &str, default_branch: &str) -> Result<Option<String>, String> {
    let range = format!("{default_branch}...{reference}");
    let diff = git.git(cwd, &["diff", "--name-only", &range, "--", "openspec"], &[])?;
    if diff.code != 0 || jsx::trim(&diff.stdout).is_empty() {
        return Ok(None);
    }
    let tree = git.git(cwd, &["ls-tree", "-r", "--name-only", reference, "--", "openspec/specs", "openspec/changes"], &[])?;
    if tree.code != 0 {
        return Ok(None);
    }
    let mut docs = Vec::new();
    for path in tree.stdout.split('\n').map(jsx::trim).filter(|f| f.ends_with("/spec.md") && !f.starts_with("openspec/changes/archive/")) {
        let shown = git.git(cwd, &["show", &format!("{reference}:{path}")], &[])?;
        docs.push(SpecDoc { path: path.into(), text: if shown.code == 0 { shown.stdout } else { String::new() } });
    }
    let (specs, others): (Vec<_>, Vec<_>) = docs.into_iter().partition(|d| d.path.starts_with("openspec/specs/"));
    let changes: Vec<_> = others.into_iter().filter(|d| d.path.starts_with("openspec/changes/")).collect();
    let errors = rules.req_id_collisions(&specs, &changes);
    if errors.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!(
        "id di requisito già preso, rifiutato prima del push (stesso controllo di check:req-ids): {}. Rinumera la tua definizione nel primo id libero guardando sia openspec/specs sia openspec/changes.", // allow-italian: refusal Bun writes
        errors.join("; ")
    )))
}

pub fn migration_number_collision(git: &dyn Git, rules: &dyn CollisionRules, repo: &str, branch: &str, default_branch: &str) -> Result<Option<String>, String> {
    let dir = rules.migrations_dir();
    let legacy = rules.legacy_migrations_dir();
    let read = |reference: &str| -> Result<Vec<String>, String> {
        let mut args = vec!["ls-tree", "-r", "--name-only", reference, "--", dir.as_str()];
        args.extend(legacy.as_deref());
        let r = git.git(repo, &args, &[])?;
        Ok(if r.code == 0 { lines(&r.stdout).map(str::to_string).collect() } else { Vec::new() })
    };
    let base = read(default_branch)?;
    let mine = read(branch)?;
    let clash = rules.number_collisions(&mine, &base);
    if clash.is_empty() {
        return Ok(None);
    }
    let detail = clash.iter().map(|(version, files)| format!("{version}: {}", files.join(" e "))).collect::<Vec<_>>().join(" · ");
    Ok(Some(format!(
        "collisione di numeri di migration ({detail}). Due file con lo stesso contatore vogliono dire che almeno uno dei due l'ha scelto credendolo libero: l'ordine che qualcuno si aspettava e' gia' saltato. Rinumera la migration del RAMO col prefisso timestamp (`bun run migration:new <slug>`, mai le migration gia' applicate su main) e rigenera il manifest." // allow-italian: refusal Bun writes
    )))
}
