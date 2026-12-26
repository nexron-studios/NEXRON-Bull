//! An app attaching to a tab whose Claude still runs: a reloaded window, a restarted app or a
//! dropped connection. It gets the tab's state again, including the block Claude is streaming.

use std::io::Write;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{json, Value};

use crate::catalog;
use crate::limit_flow::now_ms;
use crate::live;
use crate::paths::profile_dir;
use crate::commands::SlashCommand;
use crate::models::ClaudeModel;
use crate::daemon::{Daemon, DaemonError};
use crate::partial_reply::PartialReply;
use crate::power;
use crate::protocol::{Event, LimitState, StartParams};

/// What a running tab sends again to an app that attaches. Its pump holds the lock while it takes
/// in a line and emits it, so an attaching app gets this either before a line or after its emit,
/// never a line twice or not at all.
#[derive(Default)]
pub(crate) struct Replayable {
    pub(crate) partial: PartialReply,
    /// Unanswered `can_use_tool` requests
    pub(crate) asks: Vec<Value>,
    /// What Claude listed last
    pub(crate) commands: Option<Vec<SlashCommand>>,
    /// The models Claude offered at `initialize`
    pub(crate) models: Option<Vec<ClaudeModel>>,
    /// Claude's last `background_tasks_changed`: Claude sends it only on a change, and without it
    /// the app would not know which shells or agents of a finished chat still run.
    background_tasks: Option<Value>,
    /// Claude's last `bridge_state` while Remote Control is on: an app that attaches would show it
    /// off otherwise, and a click there would turn it on again instead of ending it.
    pub(crate) bridge_state: Option<Value>,
}

impl Replayable {
    /// A raw line of Claude's.
    pub(crate) fn track(&mut self, event: &Value) {
        self.partial.observe(event);
        match event["type"].as_str() {
            // A finished or interrupted turn leaves no ask open.
            Some("result") => self.asks.clear(),
            Some("control_request") if event["request"]["subtype"] == "can_use_tool" => self.asks.push(event.clone()),
            Some("system") if event["subtype"] == "background_tasks_changed" => self.background_tasks = Some(event.clone()),
            Some("system") if event["subtype"] == "bridge_state" => self.bridge_state = Some(event.clone()),
            _ => {}
        }
    }

    pub(crate) fn has_background_agents(&self) -> bool {
        self.background_tasks.as_ref().is_some_and(power::lists_agents)
    }
}

pub(crate) fn locked(replayable: &Mutex<Replayable>) -> MutexGuard<'_, Replayable> {
    replayable.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// How attaching to a tab's running Claude went.
enum Attach {
    Done,
    /// Another Claude runs in the tab now.
    Replaced,
    /// No Claude runs in the tab anymore; it starts anew.
    Ended,
}

impl<W: Write + Send + 'static> Daemon<W> {
    /// Reports the tab's running session with its state, so a queued message of the app goes
    /// through; `None` when no Claude runs there and it has to start.
    pub(crate) fn attach_running(self: &Arc<Self>, id: Option<u64>, params: &StartParams) -> Option<Result<(), DaemonError>> {
        self.settle_missed_turn_end(&params.tab);
        loop {
            let replayable = self.replayable_of(&params.tab)?;
            match self.attach(id, params, &replayable) {
                Attach::Done => return Some(self.catch_up(&params.tab, params)),
                // Claude was replaced in between (a move): attach to the one running now.
                Attach::Replaced => {}
                Attach::Ended => return None,
            }
        }
    }

    pub(crate) fn replayable_of(&self, tab: &str) -> Option<Arc<Mutex<Replayable>>> {
        self.sessions().get(tab).map(|session| Arc::clone(&session.replayable))
    }

    /// Holds the tab's replay lock throughout, so the replay is ordered against the pump's lines.
    fn attach(&self, id: Option<u64>, params: &StartParams, gate: &Arc<Mutex<Replayable>>) -> Attach {
        let replayable = locked(gate);
        let (session_id, is_counted, (pid, result_at), (profile, cwd), limit) = {
            let sessions = self.sessions();
            let Some(session) = sessions.get(&params.tab) else { return Attach::Ended };
            if !Arc::ptr_eq(gate, &session.replayable) {
                return Attach::Replaced;
            }
            let is_counted = session.is_working || session.is_clearing();
            let place = (session.params.profile.clone(), session.params.cwd.clone());
            (session.session_id.clone(), is_counted, (session.child.id(), session.result_at), place, session.limit.clone())
        };
        // agentd counts a turn from a message it sent. Claude also starts turns by itself (a
        // background task that finished, a prompt over Remote Control), and nothing may stream for
        // minutes during a tool call: without Claude's own word the app would show the chat as done.
        // Not just after a result, when Claude may not have written `idle` yet. Read after the
        // sessions lock, like `idle_despite_turn`.
        let is_settled = now_ms().saturating_sub(result_at) >= IDLE_SETTLE_MS;
        let working = is_counted || is_settled && profile_dir(profile.clone()).is_ok_and(|dir| live::is_busy(&dir, pid));
        let tab = &params.tab;
        let (profile, account) = catalog::account_of(profile);
        self.emit(&Event::Started { id, tab: tab.clone(), session_id: session_id.clone(), working, profile, account, cwd });
        if let Some(commands) = replayable.commands.clone() {
            self.emit(&Event::Commands { tab: tab.clone(), commands });
        }
        if let Some(models) = replayable.models.clone() {
            self.emit(&Event::Models { tab: tab.clone(), models });
        }
        self.replay_title(tab, &session_id);
        // Before the asks: an open ask is what the app shows last.
        if let Some(event) = replayable.partial.replay(tab) {
            self.emit(&event);
        }
        self.replay_asks(tab, &replayable.asks);
        if let Some(event) = replayable.background_tasks.clone() {
            self.emit(&Event::Claude { tab: tab.clone(), event });
        }
        // Always, `off` included: an app that missed the `off` while it was away would show it on.
        let bridge_state = replayable.bridge_state.clone().unwrap_or_else(|| json!({ "type": "system", "subtype": "bridge_state", "state": "off" }));
        self.emit(&Event::Claude { tab: tab.clone(), event: bridge_state });
        if limit != LimitState::None {
            self.emit(&Event::Limit { tab: tab.clone(), state: limit });
        }
        Attach::Done
    }

    /// Marked, so the app can tell an approval it already knew from a new one.
    fn replay_asks(&self, tab: &str, asks: &[Value]) {
        for ask in asks {
            let mut event = ask.clone();
            if let Some(fields) = event.as_object_mut() {
                fields.insert("replay".into(), Value::Bool(true));
            }
            self.emit(&Event::Claude { tab: tab.to_string(), event });
        }
    }

    /// An answered ask is no longer replayed.
    pub(crate) fn forget_ask(&self, tab: &str, request_id: &str) {
        if let Some(replayable) = self.replayable_of(tab) {
            locked(&replayable).asks.retain(|ask| ask["request_id"] != request_id);
        }
    }
}

/// How long an idle report must stand before it counts: Claude may still write the last turn's
/// idle just after the next message went out, and switches to busy once it reads that message.
const IDLE_SETTLE_MS: u64 = 1_000;

/// Claude said it is idle after the last message went out, and has stayed so for a while.
fn is_missed_turn_end(idle_since: u64, working_since: u64, now: u64) -> bool {
    idle_since > working_since && now.saturating_sub(idle_since) >= IDLE_SETTLE_MS
}

impl<W: Write + Send + 'static> Daemon<W> {
    /// For a tab counted as working: since when, and since when its Claude says it is idle.
    pub(crate) fn idle_despite_turn(&self, tab: &str) -> Option<(u64, u64)> {
        let (profile, pid, working_since) = self
            .with_session(tab, |session| {
                session.is_working.then(|| (session.params.profile.clone(), session.child.id(), session.working_since))
            })
            .flatten()?;
        // Read without the sessions lock: every tab's pump waits on it.
        let idle_since = live::idle_since(&profile_dir(profile).ok()?, pid)?;
        Some((working_since, idle_since))
    }

    /// A chat counts as working from a sent message to its result. Claude's own session file
    /// settles it when that result never reached agentd: otherwise a restarted app shows the
    /// chat as working, and a handoff waits for its end, until the chat is stopped.
    pub(crate) fn settle_missed_turn_end(&self, tab: &str) {
        let Some((working_since, idle_since)) = self.idle_despite_turn(tab) else { return };
        if !is_missed_turn_end(idle_since, working_since, now_ms()) {
            return;
        }
        self.with_session(tab, |session| {
            // A message sent meanwhile starts a turn of its own.
            if session.working_since == working_since {
                session.is_working = false;
                eprintln!("agentd: tab {tab} counted as working, but Claude is idle since {idle_since}; settled");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_an_idle_report_after_the_message_that_has_stood_a_while() {
        let working_since = 10_000;
        assert_eq!(
            [
                is_missed_turn_end(9_000, working_since, 20_000),
                is_missed_turn_end(10_000, working_since, 20_000),
                is_missed_turn_end(10_500, working_since, 11_000),
                is_missed_turn_end(10_500, working_since, 11_500),
            ],
            [false, false, false, true]
        );
    }
}
