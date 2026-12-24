//! The limit behaviour of the daemon: notices a full account in Claude's stream, moves the
//! session to another account or parks it, and sends the waiting messages once the window resets.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, MutexGuard, Weak};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::catalog::{self, Profile};
use crate::daemon::{Daemon, DaemonError, Session};
use crate::handoff;
use crate::handoff_store;
use crate::limits::{self, RateInfo};
use crate::paths::{home, profile_dir};
use crate::protocol::{AccountRef, AfterMove, Event, LimitMode, LimitPolicy, LimitState, StartParams, WaitReason};
use crate::quota::AccountQuota;
use crate::session_move;
use crate::shell;

/// Said to Claude after a move or a reset, so the turn the limit cut off goes on. German, like
/// the chats it lands in. It names both cases: a bare "go on" after a turn that never started
/// left Claude looking for work it had not begun (seen 18.11.2026).
const CONTINUE_PROMPT: &str =
    "Das Limit hat deine Antwort auf meine letzte Nachricht unterbrochen. Mach dort weiter, oder fang sie jetzt an, falls du noch nicht begonnen hattest.";
/// Resumes one waiting chat per tick, so chats waiting for the same reset do not all hit the
/// fresh window at once.
const TICK: Duration = Duration::from_secs(10);
/// Claude names the reset to the minute; a minute later the window is surely open again.
const RESET_SLACK_MS: u64 = 60_000;
/// Neither Claude nor the quota named a reset: try again after this.
const UNKNOWN_RESET_RETRY_MS: u64 = 30 * 60_000;
const STOP_TIMEOUT: Duration = Duration::from_secs(30);
const STOP_POLL: Duration = Duration::from_millis(100);

/// A message sent to a waiting chat, kept whole (with its images) until the reset.
pub(crate) struct Queued {
    pub(crate) id: u64,
    pub(crate) content: Vec<Value>,
}

/// What a finished turn means for the limit handling.
enum TurnEnd {
    /// It ended without a limit: maybe the move card is done, maybe the next waiting message goes
    /// out. `went_through`: it did not fail at all.
    Done { is_move_settled: bool, went_through: bool, next: Option<Vec<Value>> },
    /// The account is full or its login failed; handle it with these start params and Claude's
    /// last rate info.
    Limit { params: StartParams, rate: Option<RateInfo>, reason: LimitReason },
    /// A further failure of a limit already being handled.
    Ignored,
}

/// Why Claude refused a turn in a way that a move or a wait can solve.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LimitReason {
    Full,
    LoginFailed,
}

/// What follows a move.
enum After {
    Continue { from: AccountRef },
    Wait { window: Option<String> },
    Ready,
}

impl<W: Write + Send + 'static> Daemon<W> {
    pub(crate) fn start_limit_clock(self: &Arc<Self>) {
        let daemon = Arc::downgrade(self);
        thread::spawn(move || tick_while_alive(&daemon));
    }

    pub(crate) fn set_limits(&self, id: Option<u64>, policy: LimitPolicy) -> Result<(), DaemonError> {
        let home = home().ok_or(DaemonError::NoHome)?;
        limits::save_policy(&home, &policy)?;
        *self.policy() = policy;
        self.emit(&Event::LimitsSet { id });
        Ok(())
    }

    /// Reads what one stdout line of Claude says about the account's limit.
    pub(crate) fn observe_limits(self: &Arc<Self>, tab: &str, event: &Value) {
        if let Some(rate) = limits::rate_info_of(event) {
            let policy = self.policy().clone();
            if self.with_session(tab, |session| note_rate(session, &policy, rate)) == Some(true) {
                self.in_thread(tab, Self::warn);
            }
            return;
        }
        if event["type"] != "result" {
            return;
        }
        match self.with_session(tab, |session| turn_end(session, event)) {
            Some(TurnEnd::Done { is_move_settled, went_through, next }) => {
                // A turn went through, so the login works again (on macOS no file tells, see
                // `has_failed_login`).
                if let Some(Ok(profile)) = self.with_session(tab, |session| profile_dir(session.params.profile.clone())) {
                    self.failed_logins.forget(&profile);
                    if went_through {
                        self.refusals.forget_main(&profile);
                    }
                }
                if is_move_settled {
                    self.emit(&Event::Limit { tab: tab.into(), state: LimitState::None });
                }
                if let Some(content) = next {
                    if let Err(err) = self.send_prompt(tab, &content) {
                        self.emit(&Event::Error { id: None, tab: Some(tab.into()), message: err.to_string() });
                    }
                }
            }
            Some(TurnEnd::Limit { params, rate, reason }) => self.in_thread(tab, move |daemon, tab| {
                let handled = daemon.on_limit(tab, &params, rate.as_ref(), reason);
                // A park or move that failed leaves the next limit to be handled again.
                if handled.is_err() {
                    daemon.with_session(tab, |session| session.is_handling_limit = false);
                }
                handled
            }),
            Some(TurnEnd::Ignored) | None => {}
        }
    }

    /// Runs a step that asks Anthropic or waits for Claude to stop off the stream's thread.
    fn in_thread(self: &Arc<Self>, tab: &str, step: impl FnOnce(&Arc<Self>, &str) -> Result<(), DaemonError> + Send + 'static) {
        let (daemon, tab) = (Arc::clone(self), tab.to_string());
        thread::spawn(move || {
            if let Err(err) = step(&daemon, &tab) {
                daemon.emit(&Event::Error { id: None, tab: Some(tab), message: err.to_string() });
            }
        });
    }

    /// The 5-hour window passed 90 %: a long chat writes its summary for the move while the old
    /// cache still makes that cheap, and the card offers the account the chat would move to.
    fn warn(self: &Arc<Self>, tab: &str) -> Result<(), DaemonError> {
        let (params, session_id) = self
            .with_session(tab, |session| (session.params.clone(), session.session_id.clone()))
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        let accounts = Accounts::fetch(self, false)?;
        let current_dir = profile_dir(params.profile.clone())?;
        let current = accounts.profile(&current_dir);
        let policy = self.policy().clone();
        let open = accounts.open(self, &current_dir, None);
        let candidate = limits::candidates(&policy, &limits::project_of(&params.cwd), &current_dir, &open, &accounts.quotas, None, true)
            .into_iter()
            .next();
        // Without a place to go there is nothing to suggest or prepare; the limit will park the chat.
        let Some(candidate) = candidate else { return Ok(()) };
        if session_move::is_long_chat(&current_dir, &session_id)? {
            self.ask_for_summary(tab)?;
        }
        if policy.suggest_early {
            let account = limits::account_ref(&current, accounts.quota(&current_dir), limits::FIVE_HOUR);
            self.emit(&Event::Limit { tab: tab.into(), state: LimitState::Warning { account, candidate: Some(candidate) } });
        }
        Ok(())
    }

    /// Right away when Claude is free, else once its turn ends (`turn_end`). A free chat counts as
    /// working from here, so a prompt the user sends meanwhile waits behind the request.
    fn ask_for_summary(&self, tab: &str) -> Result<(), DaemonError> {
        self.settle_missed_turn_end(tab);
        let is_free = self.with_session(tab, |session| {
            if session.handoff != handoff::Phase::None {
                return false;
            }
            if session.is_working {
                session.handoff = handoff::Phase::WantsSummary;
                return false;
            }
            session.is_working = true;
            true
        });
        if is_free == Some(true) {
            self.send_prompt(tab, &[json!({ "type": "text", "text": handoff::PREPARE_PROMPT })])?;
        }
        Ok(())
    }

    fn on_limit(self: &Arc<Self>, tab: &str, params: &StartParams, rate: Option<&RateInfo>, reason: LimitReason) -> Result<(), DaemonError> {
        let _one_move_at_a_time = self.move_turn();
        let current_dir = profile_dir(params.profile.clone())?;
        let is_retried = self.with_session(tab, |session| session.is_login_retry).ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        // Known dead and no new login since: another Claude would only be refused again.
        let is_worth_a_retry = !is_retried && !self.failed_logins.has(&current_dir);
        if reason == LimitReason::LoginFailed && is_worth_a_retry {
            // A failed restart leaves a new Claude with the old login; it is parked below.
            match self.restart_for_login(tab) {
                Ok(()) => return Ok(()),
                Err(err) => self.emit(&Event::Error { id: None, tab: Some(tab.into()), message: err.to_string() }),
            }
        }
        let accounts = Accounts::fetch(self, true)?;
        let current = accounts.profile(&current_dir);
        if reason == LimitReason::LoginFailed && self.failed_logins.note(&current_dir) {
            let message = format!("The login of {} no longer works. Log in again in Settings › Accounts.", current.label);
            self.emit(&Event::Error { id: None, tab: Some(tab.into()), message });
        }
        let quota = accounts.quota(&current_dir);
        let window = limits::full_window(rate, quota);
        let account = limits::full_account(&current, quota, rate, window.as_deref());
        if reason == LimitReason::Full {
            self.refusals.note(&current_dir, window.as_deref(), resume_at(account.resets_at_ms, now_ms()));
        }
        let policy = self.policy().clone();
        let project = limits::project_of(&params.cwd);
        let open = accounts.open(self, &current_dir, window.as_deref());
        let allowed = limits::candidates(&policy, &project, &current_dir, &open, &accounts.quotas, window.as_deref(), true);
        match (policy.mode, allowed.first(), reason) {
            (LimitMode::Auto, Some(target), _) => self.move_tab(tab, target.clone(), After::Continue { from: account }),
            (LimitMode::Ask, Some(_), _) => self.park(tab, account, window, WaitReason::Ask, allowed),
            // No reset helps a dead login; it is tried again now and then in case one was made.
            (_, _, LimitReason::LoginFailed) => {
                let account = AccountRef { resets_at_ms: None, ..account };
                self.park(tab, account, None, WaitReason::Login, allowed)
            }
            (LimitMode::Wait, _, LimitReason::Full) => self.park(tab, account, window, WaitReason::Policy, allowed),
            (_, None, LimitReason::Full) => {
                // Offered once against the folder's rule; the user decides.
                let anyway = limits::candidates(&policy, &project, &current_dir, &open, &accounts.quotas, window.as_deref(), false);
                self.park(tab, account, window, WaitReason::NoAccount, anyway)
            }
        }
    }

    fn park(&self, tab: &str, account: AccountRef, window: Option<String>, reason: WaitReason, candidates: Vec<AccountRef>) -> Result<(), DaemonError> {
        let now = now_ms();
        // A reset already passed came from stale numbers; the card should not show it either.
        let account = AccountRef { resets_at_ms: account.resets_at_ms.filter(|at| *at > now), ..account };
        let resume_at = resume_at(account.resets_at_ms, now);
        let state = self
            .with_session(tab, |session| {
                session.is_handling_limit = false;
                session.is_draining = false;
                session.waiting_until = Some(resume_at);
                // Sent at the reset but refused again: they wait once more, first in line.
                let mut queue = std::mem::take(&mut session.in_flight);
                queue.append(&mut session.queue);
                session.queue = queue;
                session.limit = LimitState::Waiting { account, window, reason, candidates, queue: Vec::new() };
                refresh_queue(session);
                session.limit.clone()
            })
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        self.emit(&Event::Limit { tab: tab.into(), state });
        Ok(())
    }

    /// Keeps a message for a waiting chat instead of sending it; false when the chat is not waiting.
    /// While a limit is being handled the message waits too: the full Claude would refuse it.
    pub(crate) fn queue_if_waiting(&self, tab: &str, content: &[Value]) -> bool {
        if !self.policy().queue {
            return false;
        }
        let id = self.next_entry.fetch_add(1, Ordering::Relaxed);
        let state = self.with_session(tab, |session| {
            if session.waiting_until.is_none() && !session.is_handling_limit {
                return None;
            }
            session.queue.push(Queued { id, content: content.to_vec() });
            refresh_queue(session);
            Some(session.limit.clone())
        });
        let Some(Some(state)) = state else { return false };
        if matches!(state, LimitState::Waiting { .. }) {
            self.emit(&Event::Limit { tab: tab.into(), state });
        }
        true
    }

    pub(crate) fn queue_remove(&self, tab: &str, entry: u64) -> Result<(), DaemonError> {
        let state = self
            .with_session(tab, |session| {
                session.queue.retain(|queued| queued.id != entry);
                refresh_queue(session);
                session.limit.clone()
            })
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        self.emit(&Event::Limit { tab: tab.into(), state });
        Ok(())
    }

    /// Claude goes on where the limit stopped it; the waiting messages follow one per finished
    /// turn (`turn_end`). Only a waiting chat or one just moved goes on: a late "send now" or tick
    /// must not start an extra turn.
    pub(crate) fn resume(&self, tab: &str, is_after_move: bool) -> Result<(), DaemonError> {
        let was_waiting = self
            .with_session(tab, |session| {
                let was_waiting = matches!(session.limit, LimitState::Waiting { .. });
                if !was_waiting && !is_after_move {
                    return None;
                }
                session.waiting_until = None;
                session.is_draining = true;
                if was_waiting {
                    session.limit = LimitState::None;
                }
                Some(was_waiting)
            })
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        let Some(was_waiting) = was_waiting else { return Ok(()) };
        if was_waiting {
            self.emit(&Event::Limit { tab: tab.into(), state: LimitState::None });
        }
        self.send_prompt(tab, &[json!({ "type": "text", "text": CONTINUE_PROMPT })])
    }

    /// The user picked an account on a card: `then` says whether Claude goes on, waits or idles there.
    pub(crate) fn limit_move(self: &Arc<Self>, tab: &str, profile: PathBuf, then: AfterMove) {
        self.in_thread(tab, move |daemon, tab| daemon.limit_move_now(tab, &profile, then));
    }

    fn limit_move_now(self: &Arc<Self>, tab: &str, profile: &Path, then: AfterMove) -> Result<(), DaemonError> {
        let (params, waiting_on, is_handling) = self
            .with_session(tab, |session| {
                let waiting_on = match &session.limit {
                    LimitState::Waiting { account, .. } => Some(account.clone()),
                    _ => None,
                };
                (session.params.clone(), waiting_on, session.is_handling_limit || self.moving().contains(tab))
            })
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        // agentd is moving or parking this chat itself; a second move would race with it.
        if is_handling {
            return Ok(());
        }
        let _one_move_at_a_time = self.move_turn();
        // A waiting chat has messages to send; moving it only to idle would strand them.
        let then = if then == AfterMove::Ready && waiting_on.is_some() { AfterMove::Continue } else { then };
        let accounts = Accounts::fetch(self, false)?;
        let target = accounts.profile(profile);
        let target_quota = accounts.quota(profile);
        let after = match then {
            AfterMove::Continue => {
                let current_dir = profile_dir(params.profile.clone())?;
                let current = accounts.profile(&current_dir);
                let from = waiting_on.unwrap_or_else(|| limits::account_ref(&current, accounts.quota(&current_dir), limits::FIVE_HOUR));
                After::Continue { from }
            }
            AfterMove::Wait => {
                let window = limits::full_window(None, target_quota);
                let full = limits::full_account(&target, target_quota, None, window.as_deref());
                return self.move_tab(tab, full, After::Wait { window });
            }
            AfterMove::Ready => After::Ready,
        };
        self.move_tab(tab, limits::account_ref(&target, target_quota, limits::FIVE_HOUR), after)
    }

    /// Stops Claude, copies the session into `target`'s profile and resumes it there. Waiting
    /// messages come along.
    fn move_tab(self: &Arc<Self>, tab: &str, target: AccountRef, after: After) -> Result<(), DaemonError> {
        let (params, session_id) = self
            .with_session(tab, |session| (session.params.clone(), session.session_id.clone()))
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        let from_dir = profile_dir(params.profile.clone())?;
        if from_dir != target.profile {
            self.restart_on(tab, &from_dir, &target.profile, StartParams { resume: Some(session_id.clone()), ..params }, &session_id)?;
        }
        // A restart starts a fresh session; without one the old Claude may hit a limit again.
        self.with_session(tab, |session| session.is_handling_limit = false);
        match after {
            After::Continue { from } => {
                let is_handoff = self.with_session(tab, |session| session.handoff.note().is_some()).unwrap_or_default();
                let state = LimitState::Moved { from, to: target, is_handoff };
                self.with_session(tab, |session| session.limit = state.clone());
                self.emit(&Event::Limit { tab: tab.into(), state });
                self.resume(tab, true)
            }
            After::Wait { window } => self.park(tab, target, window, WaitReason::Undone, Vec::new()),
            After::Ready => {
                self.with_session(tab, |session| {
                    session.waiting_until = None;
                    session.limit = LimitState::None;
                });
                self.emit(&Event::Limit { tab: tab.into(), state: LimitState::None });
                Ok(())
            }
        }
    }

    /// Claude of `tab` again, from `to`'s profile; the waiting messages survive the restart (the
    /// old Claude's exit hands them over, with everything sent until then). A failed copy or start
    /// leaves the chat where it was. A long chat goes on as a new chat that starts with a handoff
    /// note (`handoff`), so the new account does not write the whole conversation into its cache
    /// again; a short one moves whole.
    fn restart_on(self: &Arc<Self>, tab: &str, from: &Path, to: &Path, resumed: StartParams, session_id: &str) -> Result<(), DaemonError> {
        // A note whose first turn never went through (the target's login failed) moves on as it is.
        let carried_note = self.with_session(tab, |session| session.handoff.note().map(str::to_string)).flatten();
        let _starting = self.starting();
        self.moving().insert(tab.to_string());
        let stopped = self.stop(tab).and_then(|()| self.wait_until_stopped(tab));
        if let Err(err) = stopped {
            self.moving().remove(tab);
            return Err(err);
        }
        let queue = self.carried().remove(tab).unwrap_or_default();
        // Claude writes the transcript with the first message, so it is looked for only once Claude
        // has stopped.
        // On the same profile the session is where it was; a handoff note would only lose context.
        let moved = if from == to {
            self.start(None, resumed.clone())
        } else {
            session_move::carry_over(from, to, session_id, resumed.is_fresh, Some(&resumed.cwd), carried_note).and_then(|carried| {
                // Before the start, which names Claude after the title.
                self.inherit_title(from, session_id, &carried);
                let is_fresh = resumed.is_fresh || carried.is_new;
                let target = StartParams { profile: Some(to.to_path_buf()), resume: Some(carried.session_id.clone()), is_fresh, ..resumed.clone() };
                let started = self.start(None, target);
                if started.is_err() && carried.is_new {
                    handoff_store::remove(&carried.session_id);
                }
                started
            })
        };
        if let Err(err) = moved {
            if let Err(restart) = self.start(None, resumed) {
                // No Claude is left to keep them; the user at least reads what did not go out.
                return Err(move_failed(&err, &restart, &queue));
            }
            self.with_session(tab, |session| session.queue = queue);
            return Err(err);
        }
        self.with_session(tab, |session| session.queue = queue);
        Ok(())
    }

    fn move_turn(&self) -> MutexGuard<'_, ()> {
        self.move_turn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Waits for the old Claude's exit. One still busy after the timeout is ended: without stdin
    /// it could not take a message any more, so leaving it would strand the chat.
    fn wait_until_stopped(&self, tab: &str) -> Result<(), DaemonError> {
        let started = Instant::now();
        let mut has_killed = false;
        while self.moving().contains(tab) {
            if started.elapsed() > STOP_TIMEOUT && !has_killed {
                has_killed = true;
                if let Some(Err(err)) = self.with_session(tab, |session| shell::kill_with_tree(&mut session.child)) {
                    eprintln!("agentd: could not end Claude of tab {tab} for a move: {err}");
                }
            }
            if started.elapsed() > STOP_TIMEOUT * 2 {
                self.moving().remove(tab);
                return Err(DaemonError::NotStopped(tab.into()));
            }
            thread::sleep(STOP_POLL);
        }
        Ok(())
    }

    /// The old Claude of a moving tab exited: its waiting messages go to the new one.
    pub(crate) fn carry_queue(&self, tab: &str, session: &mut Session) {
        if !self.moving().contains(tab) {
            return;
        }
        let mut queue = std::mem::take(&mut session.in_flight);
        queue.append(&mut session.queue);
        self.carried().insert(tab.to_string(), queue);
    }

    fn carried(&self) -> MutexGuard<'_, HashMap<String, Vec<Queued>>> {
        self.carried.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Claude reads its login once, at its start, so a login made since (`claude /login` in a
    /// terminal) reaches a chat only through a new Claude. It goes on where the refusal stopped it;
    /// a waiting chat whose restart failed waits again.
    fn restart_for_login(self: &Arc<Self>, tab: &str) -> Result<(), DaemonError> {
        let (params, session_id, card) = self
            .with_session(tab, |session| (session.params.clone(), session.session_id.clone(), session.limit.clone()))
            .ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        let profile = profile_dir(params.profile.clone())?;
        let is_card_shown = matches!(card, LimitState::Waiting { .. });
        if let Err(err) = self.restart_on(tab, &profile, &profile, StartParams { resume: Some(session_id.clone()), ..params }, &session_id) {
            if is_card_shown {
                self.with_session(tab, |session| {
                    session.waiting_until = Some(now_ms() + UNKNOWN_RESET_RETRY_MS);
                    session.limit = card;
                    refresh_queue(session);
                });
            }
            return Err(err);
        }
        // The new Claude starts without the card; the app still shows it.
        if is_card_shown {
            self.emit(&Event::Limit { tab: tab.into(), state: LimitState::None });
        }
        self.with_session(tab, |session| session.is_login_retry = true);
        self.resume(tab, true)
    }

    /// Like `restart_for_login`, for a chat that waits for a login. Asked again once no move runs:
    /// a tick and a "send now" at once, or a move picked on the card meanwhile, must not restart
    /// Claude twice.
    fn restart_waiting_for_login(self: &Arc<Self>, tab: &str) -> Result<(), DaemonError> {
        let _one_move_at_a_time = self.move_turn();
        let is_still_waiting = self
            .with_session(tab, |session| is_waiting_for_login(session) && !session.is_handling_limit)
            .unwrap_or_default();
        if !is_still_waiting || self.moving().contains(tab) {
            return Ok(());
        }
        self.restart_for_login(tab)
    }

    /// "Send now" on a waiting card. A chat waiting for a login needs a new Claude for it, which
    /// takes a while: not on the request's thread.
    pub(crate) fn send_queue_now(self: &Arc<Self>, id: Option<u64>, tab: &str) -> Result<(), DaemonError> {
        let is_login_wait = self.with_session(tab, |session| is_waiting_for_login(session)).ok_or_else(|| DaemonError::NoTab(tab.into()))?;
        if !is_login_wait {
            return self.resume(tab, false);
        }
        let (daemon, tab) = (Arc::clone(self), tab.to_string());
        thread::spawn(move || {
            if let Err(err) = daemon.restart_waiting_for_login(&tab) {
                daemon.emit(&Event::Error { id, tab: Some(tab), message: err.to_string() });
            }
        });
        Ok(())
    }

    /// A chat whose reset came, or one waiting for a login that was made since, goes on. On macOS
    /// the login lives in the Keychain, so there only the reset retry or "send now" picks it up.
    fn resume_one_due(self: &Arc<Self>) {
        let now = now_ms();
        let due = self
            .sessions()
            .iter()
            .filter_map(|(tab, session)| {
                let is_login_wait = is_waiting_for_login(session);
                let is_logged_in_again =
                    is_login_wait && profile_dir(session.params.profile.clone()).is_ok_and(|profile| !self.failed_logins.has(&profile));
                let at = if is_logged_in_again { Some(0) } else { session.waiting_until.filter(|at| *at <= now) };
                at.map(|at| (at, tab.clone(), is_login_wait))
            })
            .min();
        let Some((_, tab, is_login_wait)) = due else { return };
        let resumed = if is_login_wait { self.restart_waiting_for_login(&tab) } else { self.resume(&tab, false) };
        if let Err(err) = resumed {
            self.emit(&Event::Error { id: None, tab: Some(tab), message: err.to_string() });
        }
    }
}

/// What a `result` line means. A turn that went through settles the move card and, while the
/// queue drains, hands the next waiting message to Claude. One message per turn, because Claude
/// merges messages sent together into one turn, and then nobody can tell which got through.
fn turn_end(session: &mut Session, event: &Value) -> TurnEnd {
    let is_failed = limits::is_failed_result(event);
    let reason = if is_failed && limits::says_login_failed(event) {
        Some(LimitReason::LoginFailed)
    } else {
        let is_full = session.rate.as_ref().is_some_and(|rate| rate.is_rejected) || limits::says_limit(event);
        (is_failed && is_full).then_some(LimitReason::Full)
    };
    if let Some(reason) = reason {
        if session.is_handling_limit || session.waiting_until.is_some() {
            // The limit already handled; left standing, it would make the next failure one.
            session.rate = None;
            return TurnEnd::Ignored;
        }
        session.is_handling_limit = true;
        return TurnEnd::Limit { params: session.params.clone(), rate: session.rate.take(), reason };
    }
    // Claude has the note now; after a turn that failed otherwise it goes along again.
    if !is_failed && session.handoff.note().is_some() {
        session.handoff = handoff::Phase::None;
        handoff_store::remove(&session.session_id);
    }
    session.in_flight.clear();
    // A refusal the turn got past (Claude fell back to another model) says nothing about the next
    // failure; left standing, an interrupt or API error would count as a full account.
    session.rate = None;
    if !is_failed {
        session.is_login_retry = false;
    }
    let is_move_settled = matches!(session.limit, LimitState::Moved { .. });
    if is_move_settled {
        session.limit = LimitState::None;
    }
    let next = if session.is_draining && !session.queue.is_empty() {
        let queued = session.queue.remove(0);
        let content = queued.content.clone();
        session.in_flight.push(queued);
        Some(content)
    } else if session.handoff == handoff::Phase::WantsSummary {
        session.is_draining = false;
        session.handoff = handoff::Phase::None;
        Some(vec![json!({ "type": "text", "text": handoff::PREPARE_PROMPT })])
    } else {
        session.is_draining = false;
        None
    };
    TurnEnd::Done { is_move_settled, went_through: !is_failed, next }
}

/// Remembers Claude's numbers and says whether to warn: once per 5-hour window, from 90 %.
fn note_rate(session: &mut Session, policy: &LimitPolicy, rate: RateInfo) -> bool {
    let is_high = rate.five_hour_percent.is_some_and(|percent| percent >= limits::SUGGEST_FROM_PERCENT);
    // An unknown reset counts as one window of its own.
    let window = rate.five_hour_resets_ms.unwrap_or_default();
    // Without the card (`suggest_early` off) a long chat still prepares its summary, see `warn`.
    let should_warn = policy.mode != LimitMode::Wait
        && !rate.is_rejected
        && is_high
        && session.waiting_until.is_none()
        && session.warned_for != Some(window);
    if should_warn {
        session.warned_for = Some(window);
    }
    session.rate = Some(rate);
    should_warn
}

fn is_waiting_for_login(session: &Session) -> bool {
    matches!(session.limit, LimitState::Waiting { reason: WaitReason::Login, .. })
}

fn refresh_queue(session: &mut Session) {
    if let LimitState::Waiting { queue, .. } = &mut session.limit {
        *queue = session.queue.iter().map(|queued| limits::queued_prompt(queued.id, &queued.content)).collect();
    }
}

fn tick_while_alive<W: Write + Send + 'static>(daemon: &Weak<Daemon<W>>) {
    loop {
        thread::sleep(TICK);
        let Some(daemon) = daemon.upgrade() else { return };
        daemon.resume_one_due();
    }
}

/// When a parked chat tries again, and until when a refusing account is no place to move to: a
/// minute after the reset, or after `UNKNOWN_RESET_RETRY_MS` when none is known or the one known
/// already passed (stale numbers); waking at once would only be refused and park again.
fn resume_at(resets_at_ms: Option<u64>, now: u64) -> u64 {
    resets_at_ms.filter(|at| *at > now).map_or(now + UNKNOWN_RESET_RETRY_MS, |at| at + RESET_SLACK_MS)
}

/// The error of a move whose fallback start failed too, naming the waiting messages it drops in
/// full: the user needs them to send them again.
fn move_failed(moved: &DaemonError, restart: &DaemonError, queue: &[Queued]) -> DaemonError {
    let cause = format!("{moved}; starting Claude again failed too: {restart}");
    if queue.is_empty() {
        return DaemonError::MoveFailed(cause);
    }
    let messages = queue
        .iter()
        .map(|queued| {
            let prompt = limits::queued_prompt(queued.id, &queued.content);
            match prompt.images {
                0 => format!("\"{}\"", prompt.text),
                images => format!("\"{}\" (+{images} images)", prompt.text),
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    DaemonError::MoveFailed(format!("{cause}; these waiting messages were not sent: {messages}"))
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX))
}

/// The profiles of this machine and their quota, fetched once per decision.
struct Accounts {
    profiles: Vec<Profile>,
    quotas: Vec<AccountQuota>,
}

impl Accounts {
    fn fetch<W: Write + Send + 'static>(daemon: &Daemon<W>, force: bool) -> Result<Self, DaemonError> {
        let home = home().ok_or(DaemonError::NoHome)?;
        let profiles = catalog::profiles(&home);
        let quotas = daemon.quota.current(&profiles, force);
        Ok(Self { profiles, quotas })
    }

    /// The profiles a chat refused for `window` may move to: a refused login or one that refused
    /// such a chat lately is no place to go, even while its numbers still look fine. The current
    /// one stays in: `candidates` reads its login.
    fn open<W: Write + Send + 'static>(&self, daemon: &Daemon<W>, current: &Path, window: Option<&str>) -> Vec<Profile> {
        let now = now_ms();
        self.profiles
            .iter()
            .filter(|profile| {
                profile.dir == current || !(daemon.failed_logins.has(&profile.dir) || daemon.refusals.has(&profile.dir, window, now))
            })
            .cloned()
            .collect()
    }

    /// A profile that left the catalog (deleted meanwhile) still has a folder and a name.
    fn profile(&self, dir: &Path) -> Profile {
        self.profiles.iter().find(|profile| profile.dir == dir).cloned().unwrap_or_else(|| Profile {
            label: dir.file_name().map(|name| name.to_string_lossy().strip_prefix(".claude-").unwrap_or("default").to_string()).unwrap_or_default(),
            dir: dir.to_path_buf(),
            email: None,
        })
    }

    fn quota(&self, dir: &Path) -> Option<&AccountQuota> {
        self.quotas.iter().find(|quota| quota.profile == dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000_000;

    #[test]
    fn waits_until_a_minute_after_a_reset_ahead() {
        assert_eq!(resume_at(Some(NOW + 5_000), NOW), NOW + 5_000 + RESET_SLACK_MS);
    }

    #[test]
    fn retries_later_after_a_reset_already_passed() {
        assert_eq!(resume_at(Some(NOW - 5_000), NOW), NOW + UNKNOWN_RESET_RETRY_MS);
    }

    #[test]
    fn retries_later_without_a_reset() {
        assert_eq!(resume_at(None, NOW), NOW + UNKNOWN_RESET_RETRY_MS);
    }

    #[test]
    fn a_failed_fallback_names_both_causes_and_the_messages_it_drops() {
        let queue = [
            Queued { id: 1, content: vec![json!({ "type": "text", "text": "erst das" })] },
            Queued { id: 2, content: vec![json!({ "type": "text", "text": "dann das" }), json!({ "type": "image", "source": {} })] },
        ];
        let error = move_failed(&DaemonError::NoTranscript("s1".into()), &DaemonError::NoHome, &queue);
        assert_eq!(
            error.to_string(),
            "transcript of session s1 not found; starting Claude again failed too: home folder unknown; these waiting messages were not sent: \"erst das\", \"dann das\" (+1 images)"
        );
    }
}
