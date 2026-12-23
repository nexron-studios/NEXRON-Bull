//! Keeps this Mac awake while Claude works, and shuts it down once everything is finished when the
//! user asked for that (Jonas, 23.12.2026). Decided here and not in the app, so it also holds with
//! the window closed. Sessions in a terminal count too: Claude writes its status for every one.
//!
//! macOS only: `caffeinate` and System Events have no counterpart agentd could test elsewhere.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, MutexGuard, Weak};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::attach;
use crate::catalog;
use crate::daemon::{Daemon, DaemonError};
use crate::limit_flow::now_ms;
use crate::live::{self, Reported};
use crate::paths::{find_transcript, home, APP_FOLDER};
use crate::protocol::{Event, LimitState, ShutdownTexts, WaitReason};

pub const IS_SUPPORTED: bool = cfg!(target_os = "macos");
/// Stands in for `osascript` in tests, which must never shut down the machine they run on.
const OSASCRIPT_VAR: &str = "AGENTD_OSASCRIPT";
const TICK: Duration = Duration::from_secs(5);
/// Everything must have been finished this long: Claude often goes on by itself a moment later.
const QUIET: Duration = Duration::from_secs(60);
/// A tab counts as working although its Claude says idle: agentd missed the end of the turn. Long,
/// because a Claude still starting up may say idle before it reads its first message.
const MISSED_END_MS: u64 = 60_000;
/// Staying awake for a limit's reset pays off for the 5-hour window, not for a weekly one.
const LONGEST_RESET_WAIT_MS: u64 = 6 * 60 * 60 * 1000;
/// shortcut: a terminal's background agent shows only in its transcript, which rests during a long
/// command (10 min at most); so a finished one counts this long too. Better once Claude reports it.
const AGENT_REST: Duration = Duration::from_secs(10 * 60);
const COUNTDOWN_SECONDS: &str = "60";
const COUNTDOWN_POLL: Duration = Duration::from_secs(1);

/// Asks System Events for something harmless: macOS puts up its permission prompt now, while the
/// user is there, and not at the shutdown when nobody is.
const PROBE: &str = r#"tell application "System Events" to get running of screen saver preferences"#;
/// Like the Apple menu: apps may still ask about unsaved work, which then stops the shutdown.
const SHUT_DOWN: &str = r#"tell application "System Events" to shut down"#;
/// The texts come as arguments, never as part of the script. Cancel makes osascript exit with 1.
const COUNTDOWN: &str = r#"on run argv
    display dialog (item 1 of argv) with title "Bull" buttons {item 2 of argv, item 3 of argv} default button 2 cancel button 1 with icon caution giving up after (item 4 of argv as integer)
end run"#;

/// How far the sessions on this machine are, all taken together: the most active one decides.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Activity {
    Finished,
    /// Waits for the user: nothing to stay awake for, but not done either.
    Unfinished,
    /// Goes on by itself once a limit resets, which only an awake Mac notices.
    Parked,
    Working,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    keep_awake: bool,
}

pub(crate) struct Power {
    keep_awake: bool,
    /// Set while the Mac shuts down once everything is finished; gone with this process.
    shutdown: Option<ShutdownTexts>,
    /// Counts the arming and disarming, so an arming that waited for macOS' prompt cannot undo a
    /// later disarming.
    shutdown_request: u64,
    finished_since: Option<Instant>,
    caffeinate: Option<Child>,
}

impl Power {
    pub(crate) fn load(home: Option<&Path>) -> Self {
        let saved = home.and_then(|home| std::fs::read(saved_path(home)).ok()).and_then(|text| serde_json::from_slice::<Saved>(&text).ok());
        Self { keep_awake: saved.is_none_or(|saved| saved.keep_awake), shutdown: None, shutdown_request: 0, finished_since: None, caffeinate: None }
    }

    pub(crate) fn is_holding_awake(&self) -> bool {
        self.caffeinate.is_some()
    }

    pub(crate) fn is_shutdown_armed(&self) -> bool {
        self.shutdown.is_some()
    }

    /// An armed shutdown keeps the finished Mac awake too, or it would sleep before the countdown.
    fn needs_awake(&self, activity: Activity) -> bool {
        match activity {
            Activity::Working => self.keep_awake || self.is_shutdown_armed(),
            Activity::Unfinished => false,
            Activity::Parked | Activity::Finished => self.is_shutdown_armed(),
        }
    }

    /// Takes in what the sessions do now; the texts once it is time for the countdown.
    fn observe(&mut self, activity: Activity, now: Instant) -> Option<ShutdownTexts> {
        if activity != Activity::Finished || self.shutdown.is_none() {
            self.finished_since = None;
            return None;
        }
        let since = *self.finished_since.get_or_insert(now);
        (now.duration_since(since) >= QUIET).then(|| self.shutdown.clone()).flatten()
    }

    fn hold_awake(&mut self, is_needed: bool) {
        // One that ended by itself holds nothing any more.
        if self.caffeinate.as_mut().is_some_and(|child| !matches!(child.try_wait(), Ok(None))) {
            self.caffeinate = None;
        }
        if is_needed && self.caffeinate.is_none() {
            // Only the system stays awake, the display may go dark. `-w`: never outlives agentd.
            let pid = std::process::id().to_string();
            match quiet(Command::new("/usr/bin/caffeinate").args(["-i", "-w", &pid])).spawn() {
                Ok(child) => self.caffeinate = Some(child),
                Err(err) => eprintln!("agentd: could not keep this Mac awake: {err}"),
            }
        } else if !is_needed {
            if let Some(mut child) = self.caffeinate.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl<W: Write + Send + 'static> Daemon<W> {
    pub(crate) fn start_power_clock(self: &Arc<Self>) {
        if !IS_SUPPORTED {
            return;
        }
        let daemon = Arc::downgrade(self);
        thread::spawn(move || tick_while_alive(&daemon));
    }

    pub(crate) fn power(&self) -> MutexGuard<'_, Power> {
        self.power.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn power_event(&self, id: Option<u64>) -> Event {
        let power = self.power();
        Event::Power { id, is_supported: IS_SUPPORTED, keep_awake: power.keep_awake, is_shutdown_armed: power.is_shutdown_armed() }
    }

    pub(crate) fn set_keep_awake(&self, id: Option<u64>, keep_awake: bool) -> Result<(), DaemonError> {
        let path = saved_path(&home().ok_or(DaemonError::NoHome)?);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(path, serde_json::to_vec(&Saved { keep_awake }).map_err(io::Error::from)?)?;
        self.power().keep_awake = keep_awake;
        self.report_power(id);
        Ok(())
    }

    /// `texts`: what the countdown says, in the app's language; `None` calls the shutdown off.
    pub(crate) fn set_shutdown(self: &Arc<Self>, id: Option<u64>, texts: Option<ShutdownTexts>) {
        let daemon = Arc::clone(self);
        let request = {
            let mut power = self.power();
            power.shutdown_request += 1;
            power.shutdown_request
        };
        // The permission prompt waits for the user; the requests behind it must not.
        thread::spawn(move || {
            if texts.is_some() && !is_shutdown_allowed() {
                // The app tells this one apart by its text (`isShutdownRefused` in `usePower.ts`).
                return daemon.emit(&Event::Error { id, tab: None, message: "shutdown not allowed by macOS".into() });
            }
            {
                let mut power = daemon.power();
                if power.shutdown_request == request {
                    power.shutdown = texts;
                    power.finished_since = None;
                }
            }
            daemon.report_power(id);
        });
    }

    /// To the asker, and to every app: each shows the same switches.
    fn report_power(&self, id: Option<u64>) {
        if id.is_some() {
            self.emit(&self.power_event(id));
        }
        self.emit(&self.power_event(None));
    }

    fn tick_power(&self) {
        let is_unused = {
            let power = self.power();
            !power.keep_awake && !power.is_shutdown_armed()
        };
        let activity = if is_unused { Activity::Finished } else { self.activity() };
        let texts = {
            let mut power = self.power();
            let is_needed = power.needs_awake(activity);
            power.hold_awake(is_needed);
            power.observe(activity, Instant::now())
        };
        if let Some(texts) = texts {
            self.count_down(&texts);
        }
    }

    /// Shows the countdown over every app and shuts down at its end, unless the user cancels.
    fn count_down(&self, texts: &ShutdownTexts) {
        let mut command = osascript(COUNTDOWN);
        command.args([&texts.message, &texts.cancel, &texts.now]).arg(COUNTDOWN_SECONDS);
        let is_accepted = match command.spawn() {
            Ok(mut dialog) => loop {
                match dialog.try_wait() {
                    Ok(Some(status)) => break status.success(),
                    Ok(None) => {}
                    Err(_) => break false,
                }
                // Called off in Bull, or Claude went on: the dialog no longer tells the truth.
                if !self.power().is_shutdown_armed() || self.activity() != Activity::Finished {
                    let _ = dialog.kill();
                    let _ = dialog.wait();
                    self.power().finished_since = None;
                    return;
                }
                thread::sleep(COUNTDOWN_POLL);
            },
            Err(_) => false,
        };
        // Once only, whatever comes of it. Work that began in the last second still wins.
        let is_due = is_accepted && self.activity() == Activity::Finished;
        let was_armed = self.power().shutdown.take().is_some();
        self.report_power(None);
        if is_due && was_armed && !osascript(SHUT_DOWN).status().is_ok_and(|status| status.success()) {
            eprintln!("agentd: macOS refused to shut down");
        }
    }

    pub(crate) fn activity(&self) -> Activity {
        self.tabs_activity().max(self.reported_activity())
    }

    /// What only agentd knows of its own tabs: starts and moves under way, chats parked at a limit,
    /// and background agents, during which Claude calls itself idle.
    fn tabs_activity(&self) -> Activity {
        if self.is_starting() || !self.moving().is_empty() {
            return Activity::Working;
        }
        let tabs: Vec<String> = self.sessions().keys().cloned().collect();
        tabs.iter().map(|tab| self.tab_activity(tab)).max().unwrap_or(Activity::Finished)
    }

    fn tab_activity(&self, tab: &str) -> Activity {
        // Only judged, not settled: a wrong guess here must not change the chat.
        let is_end_missed = self
            .idle_despite_turn(tab)
            .is_some_and(|(working_since, idle_since)| idle_since > working_since && now_ms().saturating_sub(idle_since) >= MISSED_END_MS);
        let state = self.with_session(tab, |session| {
            let is_working = session.is_working && !is_end_missed || session.is_handling_limit || session.is_draining;
            let parked = session.waiting_until.map(|_| parked_activity(&session.limit, now_ms()));
            (Arc::clone(&session.replayable), is_working, parked)
        });
        // Gone meanwhile.
        let Some((replayable, is_working, parked)) = state else { return Activity::Finished };
        // After the sessions lock, never inside it: the pump takes the two the other way round.
        let (has_agents, has_ask) = {
            let replayable = attach::locked(&replayable);
            (replayable.has_background_agents(), !replayable.asks.is_empty())
        };
        if has_agents {
            return Activity::Working;
        }
        if let Some(parked) = parked {
            return parked;
        }
        if has_ask {
            return Activity::Unfinished;
        }
        if is_working { Activity::Working } else { Activity::Finished }
    }

    /// What every Claude on this machine says about itself, in Bull and in a terminal. It also
    /// covers the turns Claude starts by itself in a tab, which agentd does not count as working.
    fn reported_activity(&self) -> Activity {
        let Some(home) = home() else { return Activity::Finished };
        // Their background agents are known from the stream (`tab_activity`).
        let own: Vec<u32> = self.sessions().values().map(|session| session.child.id()).collect();
        let mut most = Activity::Finished;
        for profile in catalog::profiles(&home) {
            for claude in live::reported(&profile.dir) {
                let mut activity = activity_of(&claude.status);
                if activity < Activity::Working && !own.contains(&claude.pid) && has_active_agent(&profile.dir, &claude) {
                    activity = Activity::Working;
                }
                if activity > most && claude.is_alive() {
                    most = activity;
                }
            }
        }
        most
    }
}

/// Whether a subagent of this session wrote to its transcript lately.
fn has_active_agent(profile: &Path, claude: &Reported) -> bool {
    let Ok(Some(transcript)) = find_transcript(Some(profile.to_path_buf()), &claude.session_id) else { return false };
    let is_recent = |changed: SystemTime| changed.elapsed().is_ok_and(|age| age < AGENT_REST);
    has_recent_file(&transcript.with_extension("").join("subagents"), &is_recent)
}

/// Also in the folders below, where a workflow may keep its agents.
fn has_recent_file(dir: &Path, is_recent: &impl Fn(SystemTime) -> bool) -> bool {
    std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| match entry.metadata() {
        Ok(meta) if meta.is_dir() => has_recent_file(&entry.path(), is_recent),
        Ok(meta) => meta.modified().is_ok_and(is_recent),
        Err(_) => false,
    })
}

/// `waiting_until` alone will not do: without a known reset it is only the next try, for ever.
fn parked_activity(card: &LimitState, now: u64) -> Activity {
    match card {
        LimitState::Waiting { reason: WaitReason::Login, .. } => Activity::Unfinished,
        LimitState::Waiting { account, .. } if account.resets_at_ms.is_some_and(|at| at.saturating_sub(now) <= LONGEST_RESET_WAIT_MS) => Activity::Parked,
        _ => Activity::Unfinished,
    }
}

fn activity_of(status: &str) -> Activity {
    match status {
        "busy" => Activity::Working,
        "waiting" => Activity::Unfinished,
        // `idle`, and `shell`: a background shell may be a dev server, which never ends
        // (Jonas, 25.11.2026: shells do not keep a chat running).
        _ => Activity::Finished,
    }
}

/// Claude Code's `task_type`s of a run that reports back, as `AGENT_TASK_TYPES` in `tabInsights.ts`.
const AGENT_TASK_TYPES: [&str; 4] = ["local_agent", "remote_agent", "in_process_teammate", "local_workflow"];

pub(crate) fn lists_agents(background_tasks: &Value) -> bool {
    // `ambient`: Claude's own housekeeping, which never ends and is no activity.
    let is_agent = |task: &Value| task["ambient"] != true && task["task_type"].as_str().is_some_and(|kind| AGENT_TASK_TYPES.contains(&kind));
    background_tasks["tasks"].as_array().is_some_and(|tasks| tasks.iter().any(is_agent))
}

fn tick_while_alive<W: Write + Send + 'static>(daemon: &Weak<Daemon<W>>) {
    loop {
        thread::sleep(TICK);
        let Some(daemon) = daemon.upgrade() else { return };
        daemon.tick_power();
    }
}

fn is_shutdown_allowed() -> bool {
    IS_SUPPORTED && osascript(PROBE).status().is_ok_and(|status| status.success())
}

fn osascript(script: &str) -> Command {
    let program = std::env::var_os(OSASCRIPT_VAR).unwrap_or_else(|| "/usr/bin/osascript".into());
    let mut command = Command::new(program);
    quiet(command.args(["-e", script]));
    command
}

/// agentd's stdout carries the protocol; a child must not write into it.
fn quiet(command: &mut Command) -> &mut Command {
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
}

fn saved_path(home: &Path) -> PathBuf {
    home.join(APP_FOLDER).join("power.json")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::AccountRef;
    use serde_json::json;

    fn power(keep_awake: bool, is_armed: bool) -> Power {
        let texts = ShutdownTexts { message: "m".into(), cancel: "c".into(), now: "n".into() };
        Power { keep_awake, shutdown: is_armed.then_some(texts), shutdown_request: 0, finished_since: None, caffeinate: None }
    }

    #[test]
    fn stays_awake_for_work_and_for_a_shutdown_ahead_but_not_for_the_user() {
        let needs = |power: Power| [Activity::Working, Activity::Parked, Activity::Unfinished, Activity::Finished].map(|activity| power.needs_awake(activity));

        assert_eq!(needs(power(true, false)), [true, false, false, false]);
        assert_eq!(needs(power(false, true)), [true, true, false, true]);
        assert_eq!(needs(power(false, false)), [false, false, false, false]);
    }

    #[test]
    fn counts_down_only_after_a_whole_quiet_minute() {
        let mut power = power(true, true);
        let start = Instant::now();
        let mut is_due = |activity, seconds| power.observe(activity, start + Duration::from_secs(seconds)).is_some();

        assert!(!is_due(Activity::Finished, 0));
        assert!(!is_due(Activity::Finished, 59));
        // Claude goes on, then a chat asks something: the minute starts over each time.
        assert!(!is_due(Activity::Working, 60));
        assert!(!is_due(Activity::Finished, 61));
        assert!(!is_due(Activity::Unfinished, 120));
        assert!(!is_due(Activity::Finished, 125));
        assert!(is_due(Activity::Finished, 185));
    }

    #[test]
    fn never_counts_down_unless_armed() {
        let mut power = power(true, false);
        let start = Instant::now();
        assert!(power.observe(Activity::Finished, start).is_none());
        assert!(power.observe(Activity::Finished, start + Duration::from_secs(600)).is_none());
    }

    #[test]
    fn takes_a_background_agent_for_work_but_not_a_shell() {
        let tasks = |kind: &str| json!({ "tasks": [{ "task_id": "b1", "task_type": kind }] });
        assert!(lists_agents(&tasks("local_agent")));
        assert!(!lists_agents(&tasks("local_bash")));
        assert!(!lists_agents(&json!({ "tasks": [{ "task_type": "local_agent", "ambient": true }] })));
        assert_eq!(["busy", "waiting", "idle", "shell"].map(activity_of), [Activity::Working, Activity::Unfinished, Activity::Finished, Activity::Finished]);
    }
    #[test]
    fn sees_a_background_agent_of_a_terminal_session_by_its_transcript() {
        let profile = std::env::temp_dir().join(format!("agentd-power-agents-{}", std::process::id()));
        let project = profile.join("projects").join("p");
        std::fs::create_dir_all(project.join("s1").join("subagents")).unwrap();
        std::fs::write(project.join("s1.jsonl"), "").unwrap();
        let claude: Reported = serde_json::from_value(json!({ "sessionId": "s1", "pid": 1, "status": "idle" })).unwrap();
        assert!(!has_active_agent(&profile, &claude));

        let agent = project.join("s1").join("subagents").join("agent-a.jsonl");
        std::fs::write(&agent, "").unwrap();
        assert!(has_active_agent(&profile, &claude));

        std::fs::File::options().write(true).open(&agent).unwrap().set_modified(SystemTime::now() - AGENT_REST).unwrap();
        assert!(!has_active_agent(&profile, &claude));
    }
    #[test]
    fn waits_only_for_a_known_reset_within_hours() {
        const HOUR_MS: u64 = 60 * 60 * 1000;
        let card = |reason, resets_at_ms| LimitState::Waiting {
            account: AccountRef { profile: PathBuf::new(), label: "work".into(), used_percent: None, resets_at_ms },
            window: None,
            reason,
            candidates: Vec::new(),
            queue: Vec::new(),
        };
        assert_eq!(parked_activity(&card(WaitReason::NoAccount, Some(3 * HOUR_MS)), 0), Activity::Parked);
        assert_eq!(parked_activity(&card(WaitReason::NoAccount, Some(50 * HOUR_MS)), 0), Activity::Unfinished);
        assert_eq!(parked_activity(&card(WaitReason::NoAccount, None), 0), Activity::Unfinished);
        assert_eq!(parked_activity(&card(WaitReason::Login, Some(HOUR_MS)), 0), Activity::Unfinished);
    }
}
