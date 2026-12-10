//! A chat's worktree from creation through `preview` to removal, against real git repositories in
//! a temp folder. Run with `cargo test --features fake-claude`.
#![cfg(feature = "fake-claude")]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

/// A fetch and a merge per request; git on Windows is slow to start.
const WAIT: Duration = Duration::from_secs(60);

struct Agentd {
    child: Child,
    stdin: ChildStdin,
    events: Receiver<Value>,
}

impl Agentd {
    fn spawn() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_agentd"))
            .arg("stdio")
            .env("AGENTD_CLAUDE", env!("CARGO_BIN_EXE_fake-claude"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("agentd starts");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, events) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                sender.send(serde_json::from_str(&line).expect("agentd writes JSON lines")).ok();
            }
        });
        let stdin = child.stdin.take().expect("piped stdin");
        Self { child, stdin, events }
    }

    /// The answer to `request`, which gets `id`; an error answer fails the test.
    fn ask(&mut self, id: u64, mut request: Value) -> Value {
        request["id"] = json!(id);
        writeln!(self.stdin, "{request}").unwrap();
        loop {
            let event = self.events.recv_timeout(WAIT).expect("answer before timeout");
            if event["id"] == id {
                assert_ne!(event["type"], "error", "{event}");
                return event;
            }
        }
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git").args(args).current_dir(dir).output().expect("git runs");
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn commit(dir: &Path, file: &str, text: &str) {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "--quiet", "-m", &format!("change {file}")]);
}

/// The temp folder as git names it: on macOS `/var` links to `/private/var`, and git reports a
/// worktree under the resolved path. Windows stays as it is, its canonical form is a `\\?\` path.
fn temp_root() -> PathBuf {
    let dir = std::env::temp_dir();
    if cfg!(windows) {
        return dir;
    }
    dir.canonicalize().expect("temp folder exists")
}

/// `base/origin.git` with one commit on `main`, cloned to `base/projects/app`.
fn repository(name: &str) -> (PathBuf, PathBuf) {
    let base = temp_root().join(format!("agentd-worktrees-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let seed = base.join("seed");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "--quiet", "-b", "main"]);
    git(&seed, &["config", "user.email", "test@example.com"]);
    git(&seed, &["config", "user.name", "Test"]);
    commit(&seed, "app.txt", "one\n");
    git(&base, &["clone", "--quiet", "--bare", "seed", "origin.git"]);
    std::fs::create_dir_all(base.join("projects")).unwrap();
    git(&base.join("projects"), &["clone", "--quiet", "../origin.git", "app"]);
    let app = base.join("projects").join("app");
    git(&app, &["config", "user.email", "test@example.com"]);
    git(&app, &["config", "user.name", "Test"]);
    (base, app)
}

/// `start` for a new chat on `cwd` that gets its own worktree.
fn start_in_worktree(tab: &str, cwd: &Path, hint: &str, root: Option<&str>) -> Value {
    json!({
        "op": "start", "tab": tab, "cwd": cwd, "profile": null, "resume": null, "model": null,
        "permission_mode": null, "worktree": { "hint": hint, "root": root }
    })
}

fn wait_for_exit(agentd: &Agentd, tab: &str) {
    loop {
        let event = agentd.events.recv_timeout(WAIT).expect("exited before timeout");
        if event["type"] == "exited" && event["tab"] == tab {
            return;
        }
    }
}

fn stop(agentd: &mut Agentd, tab: &str) {
    writeln!(agentd.stdin, "{}", json!({ "op": "stop", "tab": tab })).unwrap();
    wait_for_exit(agentd, tab);
}

/// A chat started on `cwd` in its own worktree and stopped again, so nothing holds the folder; the
/// folder its Claude worked in.
fn create(agentd: &mut Agentd, id: u64, cwd: &Path, hint: &str) -> PathBuf {
    let tab = format!("t{id}");
    let started = agentd.ask(id, start_in_worktree(&tab, cwd, hint, None));
    assert_eq!(started["type"], "started", "{started}");
    stop(agentd, &tab);
    PathBuf::from(started["cwd"].as_str().unwrap())
}

#[test]
fn a_chat_worktree_goes_through_preview_and_is_removed_once_merged() {
    let (base, app) = repository("flow");
    let mut agentd = Agentd::spawn();

    let calendar = create(&mut agentd, 1, &app, "Bitte den Kalender um eine Wochenansicht erweitern");
    assert_eq!(calendar, base.join("worktrees").join("app-kalender-wochenansicht-erweitern"));
    assert_eq!(git(&calendar, &["branch", "--show-current"]), "feat/kalender-wochenansicht-erweitern");
    let branch = agentd.ask(2, json!({ "op": "branch", "cwd": calendar.join("src") }));
    assert_eq!(branch["branch"], "feat/kalender-wochenansicht-erweitern");
    assert_eq!(PathBuf::from(branch["worktree_root"].as_str().unwrap()), calendar);
    assert_eq!(agentd.ask(3, json!({ "op": "branch", "cwd": app }))["worktree_root"], Value::Null);

    // The same topic again gets its own name.
    let again = create(&mut agentd, 4, &app, "Kalender Wochenansicht erweitern");
    assert!(again.ends_with("app-kalender-wochenansicht-erweitern-2"), "{again:?}");

    // No commit yet: nothing to merge, but preview now exists in the main checkout.
    std::fs::write(calendar.join("draft.txt"), "wip").unwrap();
    let merge = agentd.ask(5, json!({ "op": "merge_into_preview", "worktree": calendar }));
    assert_eq!(merge["outcome"], json!({ "kind": "up_to_date" }));
    assert_eq!((&merge["created_preview"], &merge["has_uncommitted"]), (&json!(true), &json!(true)));
    assert_eq!(git(&app, &["branch", "--show-current"]), "preview");

    // Uncommitted work keeps the worktree.
    let refused = agentd.ask(6, json!({ "op": "remove_worktree", "worktree": calendar }));
    assert_eq!(refused["outcome"], json!({ "kind": "uncommitted", "files": ["draft.txt"] }));
    std::fs::remove_file(calendar.join("draft.txt")).unwrap();

    commit(&calendar, "app.txt", "week view\n");
    let merge = agentd.ask(7, json!({ "op": "merge_into_preview", "worktree": calendar }));
    assert_eq!(merge["outcome"], json!({ "kind": "merged", "commits": 1 }));
    assert_eq!(merge["created_preview"], false);
    // Line endings follow the machine's `core.autocrlf`.
    assert_eq!(std::fs::read_to_string(app.join("app.txt")).unwrap().trim_end(), "week view");

    // Another chat that changed the same line clashes with the first one, and preview stays clean.
    commit(&again, "app.txt", "month view\n");
    let clash = agentd.ask(8, json!({ "op": "merge_into_preview", "worktree": again }));
    assert_eq!(
        clash["outcome"],
        json!({ "kind": "conflict", "files": ["app.txt"], "branches": ["feat/kalender-wochenansicht-erweitern"] })
    );
    assert_eq!(git(&app, &["status", "--porcelain"]), "");

    // In preview is not merged: the commit is not on origin/main yet.
    let refused = agentd.ask(9, json!({ "op": "remove_worktree", "worktree": calendar }));
    assert_eq!(refused["outcome"], json!({ "kind": "unmerged", "commits": 1, "integration": "origin/main" }));

    // Squash-merged on the remote: the content is in, the commit itself is not.
    let squash = base.join("squash");
    git(&base, &["clone", "--quiet", "origin.git", "squash"]);
    git(&squash, &["config", "user.email", "test@example.com"]);
    git(&squash, &["config", "user.name", "Test"]);
    commit(&squash, "app.txt", "week view\n");
    git(&squash, &["push", "--quiet", "origin", "main"]);

    let removed = agentd.ask(10, json!({ "op": "remove_worktree", "worktree": calendar }));
    assert_eq!(removed["outcome"], json!({ "kind": "removed", "branch": "feat/kalender-wochenansicht-erweitern" }));
    assert!(!calendar.exists());
    assert_eq!(git(&app, &["branch", "--list", "feat/kalender-wochenansicht-erweitern"]), "");

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_closed_tab_takes_only_its_own_finished_worktree_along() {
    let (base, app) = repository("tidy");
    let mut agentd = Agentd::spawn();
    let tidy = |tab: &str, cwd: &Path| json!({ "op": "tidy_worktree", "tab": tab, "cwd": cwd, "is_own_folder": true });

    // Nothing done in it: the closed tab's worktree and branch go.
    let done = create(&mut agentd, 1, &app, "nothing to keep");
    let tidied = agentd.ask(2, tidy("t1", &done));
    assert_eq!(tidied["outcome"]["kind"], "removed");
    assert_eq!(PathBuf::from(tidied["outcome"]["folder"].as_str().unwrap()), done);
    assert!(!done.exists());
    assert_eq!(git(&app, &["branch", "--list", "feat/nothing-keep"]), "");

    // Another tab's worktree, or the main checkout, is none of this tab's business.
    let other = create(&mut agentd, 3, &app, "belongs elsewhere");
    assert_eq!(agentd.ask(4, tidy("t1", &other))["outcome"], json!({ "kind": "not_own" }));
    assert_eq!(agentd.ask(5, tidy("t1", &app))["outcome"], json!({ "kind": "not_own" }));
    assert!(other.exists());

    // Work that is not on origin/main yet keeps it.
    commit(&other, "app.txt", "unfinished\n");
    let kept = agentd.ask(6, tidy("t3", &other));
    assert_eq!(
        kept["outcome"],
        json!({ "kind": "kept", "reason": { "kind": "unmerged", "commits": 1, "integration": "origin/main" } })
    );
    assert!(other.exists());

    // A worktree the chat removed from inside: git took it out, the folder its Claude sat in stayed.
    // Only the app can still tie it to the tab.
    let hollow = base.join("worktrees").join("app-merged-by-chat").join("src");
    std::fs::create_dir_all(&hollow).unwrap();
    let unknown = json!({ "op": "tidy_worktree", "tab": "t8", "cwd": hollow });
    assert_eq!(agentd.ask(9, unknown)["outcome"], json!({ "kind": "not_own" }));
    assert!(hollow.exists());
    let tidied = agentd.ask(7, tidy("t8", &hollow));
    assert_eq!(tidied["outcome"]["kind"], "removed");
    assert!(!base.join("worktrees").join("app-merged-by-chat").exists());

    // A file left in such a folder is kept.
    let leftover = base.join("worktrees").join("app-with-notes");
    std::fs::create_dir_all(&leftover).unwrap();
    std::fs::write(leftover.join("notes.md"), "keep me").unwrap();
    assert_eq!(agentd.ask(8, tidy("t9", &leftover))["outcome"], json!({ "kind": "not_own" }));
    assert!(leftover.join("notes.md").exists());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn removal_waits_for_a_running_chat_and_spares_linked_folders() {
    let (_base, app) = repository("removal");
    let mut agentd = Agentd::spawn();
    let worktree = create(&mut agentd, 1, &app, "linked modules");

    agentd.ask(2, json!({ "op": "start", "tab": "t1", "cwd": worktree, "profile": null, "resume": null, "model": null, "permission_mode": null }));
    let busy = agentd.ask(3, json!({ "op": "remove_worktree", "worktree": worktree }));
    assert_eq!(busy["outcome"], json!({ "kind": "in_use" }));
    stop(&mut agentd, "t1");

    // A junction to the main checkout's modules, ignored like node_modules is.
    let modules = app.join("node_modules");
    std::fs::create_dir_all(&modules).unwrap();
    std::fs::write(modules.join("kept.js"), "").unwrap();
    std::fs::write(worktree.join(".gitignore"), "node_modules\n").unwrap();
    git(&worktree, &["add", ".gitignore"]);
    git(&worktree, &["commit", "--quiet", "-m", "ignore modules"]);
    git(&worktree, &["push", "--quiet", "origin", "HEAD:main"]);
    link(&modules, &worktree.join("node_modules"));

    let removed = agentd.ask(4, json!({ "op": "remove_worktree", "worktree": worktree }));
    assert_eq!(removed["outcome"]["kind"], "removed");
    assert!(!worktree.exists());
    assert!(modules.join("kept.js").exists(), "the link's target must survive");

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_main_checkout_that_is_not_ready_for_preview_is_left_alone() {
    let (_base, app) = repository("main-busy");
    let mut agentd = Agentd::spawn();
    let worktree = create(&mut agentd, 1, &app, "Header");
    commit(&worktree, "header.txt", "header
");

    // No preview yet, and switching would carry the user's edit along.
    std::fs::write(app.join("app.txt"), "edited
").unwrap();
    let dirty = agentd.ask(2, json!({ "op": "merge_into_preview", "worktree": worktree }));
    assert_eq!(dirty["outcome"], json!({ "kind": "main_dirty" }));
    assert_eq!(git(&app, &["branch", "--show-current"]), "main");
    git(&app, &["checkout", "--", "app.txt"]);

    // preview exists, but the user switched the main checkout elsewhere.
    git(&app, &["branch", "preview"]);
    let elsewhere = agentd.ask(3, json!({ "op": "merge_into_preview", "worktree": worktree }));
    assert_eq!(elsewhere["outcome"], json!({ "kind": "main_elsewhere", "branch": "main" }));
    assert_eq!(git(&app, &["log", "-1", "--format=%s", "preview"]), "change app.txt");

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_chat_on_a_subfolder_works_in_the_same_subfolder_of_its_worktree() {
    let (base, app) = repository("subfolder");
    std::fs::create_dir_all(app.join("src")).unwrap();
    commit(&app, "src/lib.txt", "lib
");
    git(&app, &["push", "--quiet", "origin", "main"]);
    let mut agentd = Agentd::spawn();

    let made = create(&mut agentd, 1, &app.join("src"), "Parser");
    assert_eq!(made, base.join("worktrees").join("app-parser").join("src"));

    // The removal finds the worktree from its subfolder too.
    let removed = agentd.ask(2, json!({ "op": "remove_worktree", "worktree": made }));
    assert_eq!(removed["outcome"], json!({ "kind": "removed", "branch": "feat/parser" }));
    assert!(!base.join("worktrees").join("app-parser").exists());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_tab_started_again_gets_the_worktree_made_the_first_time() {
    let (base, app) = repository("retry");
    let mut agentd = Agentd::spawn();

    let first = agentd.ask(1, start_in_worktree("t1", &app, "Login", None));
    stop(&mut agentd, "t1");
    let again = agentd.ask(2, start_in_worktree("t1", &app, "Login", None));
    assert_eq!(again["cwd"], first["cwd"]);
    assert!(!base.join("worktrees").join("app-login-2").exists());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_stop_while_the_worktree_is_made_starts_no_claude_and_takes_it_away() {
    let (base, app) = repository("stopped");
    let mut agentd = Agentd::spawn();

    writeln!(agentd.stdin, "{}", start_in_worktree("t1", &app, "Gone", None)).unwrap();
    stop(&mut agentd, "t1");
    assert!(!base.join("worktrees").join("app-gone").exists());
    assert_eq!(git(&app, &["branch", "--list", "feat/gone"]), "");

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_start_after_a_stop_takes_the_stop_back_and_makes_one_worktree() {
    let (base, app) = repository("revived");
    let mut agentd = Agentd::spawn();

    writeln!(agentd.stdin, "{}", start_in_worktree("t1", &app, "Again", None)).unwrap();
    writeln!(agentd.stdin, "{}", json!({ "op": "stop", "tab": "t1" })).unwrap();
    writeln!(agentd.stdin, "{}", start_in_worktree("t1", &app, "Again", None)).unwrap();
    let started = loop {
        let event = agentd.events.recv_timeout(WAIT).expect("started before timeout");
        assert_ne!(event["type"], "exited", "the second start must win over the stop");
        if event["type"] == "started" && event["tab"] == "t1" {
            break event;
        }
    };
    assert_eq!(PathBuf::from(started["cwd"].as_str().unwrap()), base.join("worktrees").join("app-again"));
    assert!(!base.join("worktrees").join("app-again-2").exists());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_stop_while_the_worktree_fails_still_ends_with_exited() {
    let (_base, app) = repository("stopped-failing");
    // No integration branch anywhere: the creation fails after a few git calls.
    git(&app, &["branch", "-m", "main", "work"]);
    git(&app, &["remote", "remove", "origin"]);
    let mut agentd = Agentd::spawn();

    writeln!(agentd.stdin, "{}", start_in_worktree("t1", &app, "Never", None)).unwrap();
    writeln!(agentd.stdin, "{}", json!({ "op": "stop", "tab": "t1" })).unwrap();
    let mut seen = Vec::new();
    while !seen.contains(&"exited".to_string()) {
        let event = agentd.events.recv_timeout(WAIT).expect("exited before timeout");
        if event["tab"] == "t1" {
            seen.push(event["type"].as_str().unwrap_or_default().to_string());
        }
    }
    assert_eq!(seen, ["worktree_refused", "exited"]);

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_merge_someone_left_open_in_the_main_checkout_is_left_alone() {
    let (_base, app) = repository("open-merge");
    let mut agentd = Agentd::spawn();
    let worktree = create(&mut agentd, 1, &app, "Footer");
    commit(&worktree, "footer.txt", "footer\n");
    git(&app, &["switch", "--quiet", "-c", "side"]);
    commit(&app, "side.txt", "side\n");
    git(&app, &["switch", "--quiet", "main"]);
    git(&app, &["merge", "--quiet", "--no-ff", "--no-commit", "side"]);

    let merge = agentd.ask(2, json!({ "op": "merge_into_preview", "worktree": worktree }));
    assert_eq!(merge["outcome"], json!({ "kind": "main_merging" }));
    assert!(!git(&app, &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).is_empty());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_dry_run_says_whether_a_removal_would_go_through_while_the_chat_runs() {
    let (_base, app) = repository("dry-run");
    let mut agentd = Agentd::spawn();
    let worktree = create(&mut agentd, 1, &app, "Sidebar");
    agentd.ask(2, json!({ "op": "start", "tab": "t2", "cwd": worktree, "profile": null, "resume": null, "model": null, "permission_mode": null }));
    let dry = |id: u64| json!({ "id": id, "op": "remove_worktree", "worktree": worktree, "dry_run": true });

    std::fs::write(worktree.join("draft.txt"), "wip").unwrap();
    assert_eq!(agentd.ask(3, dry(3))["outcome"], json!({ "kind": "uncommitted", "files": ["draft.txt"] }));
    std::fs::remove_file(worktree.join("draft.txt")).unwrap();
    assert_eq!(agentd.ask(4, dry(4))["outcome"], json!({ "kind": "removable", "branch": "feat/sidebar" }));
    assert!(worktree.exists());
    stop(&mut agentd, "t2");

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_default_branch_with_another_name_is_the_integration_branch() {
    let (base, app) = repository("trunk");
    git(&app, &["push", "--quiet", "origin", "main:trunk"]);
    git(&base.join("origin.git"), &["symbolic-ref", "HEAD", "refs/heads/trunk"]);
    git(&app, &["push", "--quiet", "origin", "--delete", "main"]);
    git(&app, &["remote", "set-head", "origin", "trunk"]);
    // Only the remote's default branch has it.
    git(&app, &["switch", "--quiet", "-c", "trunk-work"]);
    commit(&app, "trunk.txt", "trunk\n");
    git(&app, &["push", "--quiet", "origin", "HEAD:trunk"]);
    git(&app, &["switch", "--quiet", "main"]);
    let mut agentd = Agentd::spawn();

    let made = create(&mut agentd, 1, &app, "Menu");
    assert!(made.join("trunk.txt").exists());

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[test]
fn a_relative_worktree_folder_is_refused() {
    let (_base, app) = repository("relative");
    let mut agentd = Agentd::spawn();

    let refused = agentd.ask(1, start_in_worktree("t1", &app, "x", Some("trees")));
    assert_eq!((&refused["type"], &refused["tab"], &refused["kind"]), (&json!("worktree_refused"), &json!("t1"), &json!("relative_root")));

    drop(agentd.stdin);
    assert!(agentd.child.wait().unwrap().success());
}

#[cfg(windows)]
fn link(target: &Path, link: &Path) {
    let status = Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success());
}

#[cfg(not(windows))]
fn link(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}
