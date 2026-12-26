//! Owns the Claude processes, one per tab, and turns requests into stdin
//! writes and stdout lines into events.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::attach::{self, Replayable};
use crate::catalog;
use crate::chat;
use crate::claude;
use crate::commands;
use crate::models;
use crate::chat_image;
use crate::false_failure::{self, LastReply};
use crate::file_diff;
use crate::files;
use crate::shell;
use crate::stream_coalesce::{is_subagent_stream, Coalescer};
use crate::git;
use crate::handoff;
use crate::handoff_store;
use crate::limit_flow::{now_ms, Queued};
use crate::login_failures::LoginFailures;
use crate::session_move;
use crate::limits::{self, RateInfo};
use crate::live;
use crate::quota::QuotaCache;
use crate::usage::UsageIndex;
use crate::paths::{find_transcript, home, profile_dir};
use crate::power::Power;
use crate::profile_defaults;
use crate::session_settings::PendingChange;
use crate::profile_setup;
use crate::removal;
use crate::rewind;
use crate::subagents;
use crate::title_flow::TitleRequest;
use crate::titles::TitleStore;
use crate::protocol::{Envelope, Event, HistoryParams, LimitPolicy, LimitState, Request, StartParams, TabInfo};

/// What Claude reads as the answer to the approval `/clear` cut short.
const CLEAR_DENIAL: &str = "The user cleared the chat instead.";
/// Claude answers the control requests the app sends (context usage, rewinding) within a second;
/// past this it is stuck, and the app must hear so instead of waiting forever.
const CONTROL_WAIT: Duration = Duration::from_secs(60);
/// Lines read ahead of the pump. A few hundred absorb a burst of tokens while the pump emits; when
/// `emit` falls behind the reader stops too, the pipe fills and Claude waits, instead of agentd
/// queueing its output without end. A slow app does not hold up `emit`: the server gives each app
/// a bounded backlog of its own (`server::APP_BACKLOG`).
const QUEUED_LINES: usize = 256;
/// Claude does not exit on a closed stdin while a background shell or agent of its own still runs
/// (a polling script, a dev server), so the chat could neither close, move nor be deleted. One
/// still there after this long without a turn is ended, with everything it started.
const STOP_GRACE: Duration = Duration::from_secs(5);
const LINGER_POLL: Duration = Duration::from_millis(200);
/// Removed tabs `tabs` still reports; more than ever ran at once, so none falls out in time.
const MAX_CLOSED: usize = 200;

#[derive(Debug, thiserror::Error)]
pub enum DaemonError {
    /// The app takes this text for "no Claude runs there" (`isRefusal` in `src/utils/chatTab.ts`).
    #[error("no running tab {0}")]
    NoTab(String),
    #[error("session {0} is still running; stop it first")]
    SessionRunning(String),
    /// Every app dropped the tab (`Event::Closed` went out again with this error).
    #[error("tab {0} was removed")]
    Closed(String),
    #[error("transcript of session {0} not found")]
    NoTranscript(String),
    #[error("tab {tab} now runs another session than {expected}; nothing cleared")]
    SessionChanged { tab: String, expected: String },
    #[error("home folder unknown")]
    NoHome,
    #[error("Claude in tab {0} did not stop")]
    NotStopped(String),
    /// A move failed and so did starting Claude again where it was.
    #[error("{0}")]
    MoveFailed(String),
    #[error(transparent)]
    Claude(#[from] claude::ClaudeError),
    #[error(transparent)]
    Removal(#[from] removal::RemovalError),
    #[error(transparent)]
    ProfileSetup(#[from] profile_setup::ProfileSetupError),
    #[error(transparent)]
    ChatImage(#[from] chat_image::ChatImageError),
    #[error(transparent)]
    Io(#[from] io::Error),
}

pub(crate) struct Session {
    pub(crate) child: Child,
    stdin: Option<ChildStdin>,
    pub(crate) session_id: String,
    /// Between a sent message and its result; told to an app that attaches later.
    pub(crate) is_working: bool,
    /// When the message that set `is_working` went out (ms since epoch), to tell a later idle
    /// report of Claude's from one before it.
    pub(crate) working_since: u64,
    /// When Claude's last result arrived (ms since epoch): just after it, Claude's own status may
    /// still say the turn runs.
    pub(crate) result_at: u64,
    /// The session a sent `/clear` replaces, until Claude reports the new one in `system`/`init`.
    clearing: Option<String>,
    /// How Claude was started, to start it again on another account.
    pub(crate) params: StartParams,
    /// Claude's last word on the account's limit.
    pub(crate) rate: Option<RateInfo>,
    /// The limit card, sent again to an app that attaches later.
    pub(crate) limit: LimitState,
    /// When a chat waiting for its reset goes on (ms since epoch).
    pub(crate) waiting_until: Option<u64>,
    /// Messages sent while it waits.
    pub(crate) queue: Vec<Queued>,
    /// The 5-hour window (its reset) the 90 % warning was sent for.
    pub(crate) warned_for: Option<u64>,
    /// A limit of this Claude is being dealt with (move or park on its way): the failures of the
    /// messages queued behind it in Claude are the same limit, not new ones.
    pub(crate) is_handling_limit: bool,
    /// After a reset or move the waiting messages go out one per turn; this is the one Claude has
    /// now. A new limit puts it back first in line instead of losing it.
    pub(crate) in_flight: Vec<Queued>,
    /// The queue is going out, one message per finished turn.
    pub(crate) is_draining: bool,
    /// What an app that attaches later gets again, see `attach`.
    pub(crate) replayable: Arc<Mutex<Replayable>>,
    /// Mode, model or effort changes Claude has not answered yet.
    pub(crate) configuring: Vec<PendingChange>,
    /// Where the chat stands with a move to another account as a new chat.
    pub(crate) handoff: handoff::Phase,
    /// This Claude was started to read a new login (`limit_flow::restart_for_login`): if its
    /// login fails too, the login really is dead.
    pub(crate) is_login_retry: bool,
}

impl Session {
    /// A sent `/clear` waits for Claude to report the new session.
    pub(crate) fn is_clearing(&self) -> bool {
        self.clearing.is_some()
    }
}

/// A control request the app sent through `control`, waiting for Claude's response.
struct PendingControl {
    tab: String,
    answer: mpsc::Sender<Value>,
}

pub struct Daemon<W: Write + Send + 'static> {
    sessions: Mutex<HashMap<String, Session>>,
    /// By request id; dropped with the tab's Claude, which tells the waiter it exited.
    controls: Mutex<HashMap<String, PendingControl>>,
    out: Mutex<W>,
    next_request: AtomicU64,
    pub(crate) next_entry: AtomicU64,
    pub(crate) quota: QuotaCache,
    usage: UsageIndex,
    policy: Mutex<LimitPolicy>,
    pub(crate) power: Mutex<Power>,
    /// Tabs whose Claude is stopped to move it to another account, until it reported `exited`.
    pub(crate) moving: Mutex<HashSet<String>>,
    /// The waiting messages of a moving tab, from its old Claude's exit until the new one starts.
    pub(crate) carried: Mutex<HashMap<String, Vec<Queued>>>,
    /// One move at a time, so each picks its account from numbers the move before it left.
    pub(crate) move_turn: Mutex<()>,
    /// Profiles whose login Claude refused, with their credentials' last change then: a new
    /// login changes the file and makes the profile usable again.
    pub(crate) failed_logins: LoginFailures,
    /// Profiles that refused a chat as full, until their reset; see `limits::Refusals`.
    pub(crate) refusals: limits::Refusals,
    /// Chat titles by session id, see `title_flow`.
    pub(crate) titles: TitleStore,
    /// Tabs with a title call running, each with the newest message sent meanwhile.
    title_waiting: Mutex<HashMap<String, Option<TitleRequest>>>,
    /// Tabs whose worktree is being made before their Claude starts, each with whether a stop
    /// came meanwhile; see `worktree_flow`.
    creating_worktrees: Mutex<HashMap<String, bool>>,
    /// Starts of a Claude under way, also as part of a restart (`limit_flow::restart_on`) or after
    /// a worktree was made. Until it runs the tab is in no other map: in a restart `moving` ends
    /// with the old Claude's exit and `carried` is taken before the copy and the start, which can
    /// take a while (on Windows a copy of claude.exe).
    starting: AtomicUsize,
    /// Tabs removed in some app, newest last; none of them starts again. See `Request::Close`.
    closed: Mutex<VecDeque<String>>,
}

/// A start under way, see `Daemon::starting`; counts until dropped.
pub(crate) struct Starting<'a>(&'a AtomicUsize);

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl<W: Write + Send + 'static> Daemon<W> {
    pub fn new(out: W) -> Arc<Self> {
        let policy = home().map(|home| limits::load_policy(&home)).unwrap_or_default();
        let daemon = Arc::new(Self {
            sessions: Mutex::new(HashMap::new()),
            controls: Mutex::new(HashMap::new()),
            out: Mutex::new(out),
            next_request: AtomicU64::new(1),
            next_entry: AtomicU64::new(1),
            quota: QuotaCache::default(),
            usage: UsageIndex::default(),
            policy: Mutex::new(policy),
            power: Mutex::new(Power::load(home().as_deref())),
            moving: Mutex::new(HashSet::new()),
            carried: Mutex::new(HashMap::new()),
            move_turn: Mutex::new(()),
            failed_logins: LoginFailures::default(),
            refusals: limits::Refusals::default(),
            titles: TitleStore::load(home().as_deref()),
            title_waiting: Mutex::new(HashMap::new()),
            creating_worktrees: Mutex::new(HashMap::new()),
            starting: AtomicUsize::new(0),
            closed: Mutex::new(VecDeque::new()),
        });
        daemon.start_limit_clock();
        daemon.start_power_clock();
        daemon
    }

    /// Reads requests until the input closes, then ends every session.
    pub fn serve(self: &Arc<Self>, input: impl BufRead) {
        for line in input.lines() {
            let Ok(line) = line else { break };
            self.request(&line);
        }
        let tabs: Vec<String> = self.sessions().keys().cloned().collect();
        for tab in tabs {
            // Already gone means it exited on its own; nothing left to close.
            let _ = self.stop(&tab);
        }
    }

    /// One request line; the app calls this directly, `serve` for each stdin line.
    pub fn request(self: &Arc<Self>, line: &str) {
        if line.trim().is_empty() {
            return;
        }
        match serde_json::from_str::<Envelope>(line) {
            Ok(envelope) => self.handle(envelope),
            Err(err) => {
                // An op this version does not know still answers its caller instead of leaving it waiting.
                let id = serde_json::from_str::<Value>(line).ok().and_then(|v| v["id"].as_u64());
                self.emit(&Event::Error { id, tab: None, message: format!("bad request: {err}") })
            }
        }
    }

    fn handle(self: &Arc<Self>, Envelope { id, request }: Envelope) {
        let tab = tab_of(&request);
        let outcome = match request {
            Request::Hello => {
                self.emit(&Event::Hello {
                    id,
                    version: env!("CARGO_PKG_VERSION"),
                    build: env!("AGENTD_BUILD"),
                    os: std::env::consts::OS,
                });
                Ok(())
            }
            Request::Start(params) => self.start(id, params),
            Request::Send { tab, content, .. } if self.queue_if_waiting(&tab, &content) => Ok(()),
            Request::Send { tab, content, uuid } => {
                self.send_stamped(&tab, &content, uuid.as_deref()).inspect(|()| self.retitle(&tab, &content))
            }
            Request::Interrupt { tab } => self.control(&tab, json!({ "subtype": "interrupt" })),
            Request::Permission { tab, request_id, decision } => {
                self.forget_ask(&tab, &request_id);
                let answered = self.write(&tab, &json!({
                    "type": "control_response",
                    "response": { "subtype": "success", "request_id": &request_id, "response": decision },
                }));
                // Every app drops its card, also the ones that did not decide.
                answered.map(|()| self.emit(&Event::PermissionResolved { tab, request_id }))
            }
            Request::Stop { tab } => self.stop(&tab).map(|()| self.end_if_lingering(&tab)),
            Request::Close { tab } => self.close(id, tab),
            Request::Clear { tab, session_id } => self.clear(id, &tab, &session_id),
            Request::History(params) => self.history(id, params),
            Request::SubagentHistory { profile, session_id } => {
                // Every transcript of every subagent, again after each one finishes: not on this thread.
                self.answer_later(move || match subagent_history(profile, &session_id) {
                    Ok(agents) => Event::SubagentHistory { id, agents },
                    Err(err) => Event::Error { id, tab: None, message: err.to_string() },
                });
                Ok(())
            }
            Request::Profiles => {
                let home = home().ok_or(DaemonError::NoHome);
                home.map(|home| self.emit(&Event::Profiles { id, profiles: catalog::profiles(&home) }))
            }
            Request::Recent { limit } => home().ok_or(DaemonError::NoHome).map(|home| {
                let mut sessions = catalog::recent_sessions(&catalog::profiles(&home), limit);
                for session in &mut sessions {
                    if let Some(title) = self.titles.get(&session.session_id) {
                        session.title = title;
                    }
                }
                self.emit(&Event::Recent { id, sessions });
            }),
            Request::MoveSession { from, to, session_id, is_fresh } => self.move_session(id, from, to, session_id, is_fresh),
            Request::DeleteSession { profile, session_id } => self.delete_session(id, profile, session_id),
            Request::CreateProfile { name } => home().ok_or(DaemonError::NoHome).and_then(|home| {
                let profile = profile_setup::create_profile(&home, &name)?;
                self.emit(&Event::ProfileCreated { id, profile });
                Ok(())
            }),
            Request::Running => {
                let closed = self.closed().clone();
                let tabs = self.sessions().keys().filter(|tab| !closed.contains(tab)).cloned().collect();
                self.emit(&Event::Running { id, tabs });
                Ok(())
            }
            Request::Tabs => {
                // A removed tab whose Claude still finishes its turn is no tab to open any more.
                let closed: Vec<String> = self.closed().iter().cloned().collect();
                let tabs = self.tab_infos().into_iter().filter(|info| !closed.contains(&info.tab)).collect();
                self.emit(&Event::Tabs { id, tabs, closed });
                Ok(())
            }
            Request::Quota { force } => self.in_background(move |daemon, profiles| {
                Event::Quota { id, accounts: daemon.quota.current(&profiles, force) }
            }),
            Request::Usage { days } => self.in_background(move |daemon, profiles| {
                let report = daemon.usage.report(&profiles, days);
                Event::Usage { id, days, rows: report.rows, tools: report.tools, sessions: report.sessions }
            }),
            // A folder on a slow network drive must not hold up the requests behind it.
            Request::SetLimits { policy } => self.set_limits(id, policy),
            Request::Power => {
                self.emit(&self.power_event(id));
                Ok(())
            }
            Request::SetKeepAwake { keep_awake } => self.set_keep_awake(id, keep_awake),
            Request::SetShutdown { texts } => {
                self.set_shutdown(id, texts);
                Ok(())
            }
            Request::LimitMove { tab, profile, then } => {
                self.limit_move(&tab, profile, then);
                Ok(())
            }
            Request::QueueRemove { tab, entry } => self.queue_remove(&tab, entry),
            Request::QueueSend { tab } => self.send_queue_now(id, &tab),
            Request::Branch { cwd } => {
                self.answer_later(move || {
                    let checkout = git::checkout_of(&cwd);
                    let worktree_root = checkout.as_ref().and_then(|c| c.worktree_root.as_ref()).map(|top| top.to_string_lossy().into_owned());
                    let is_submodule = checkout.as_ref().is_some_and(|c| c.is_submodule);
                    Event::Branch { id, branch: checkout.and_then(|c| c.branch), worktree_root, is_submodule }
                });
                Ok(())
            }
            Request::ListFiles { cwd, limit } => {
                self.answer_later(move || {
                    let files::FileList { files, is_truncated } = files::list_files(&cwd, limit);
                    Event::Files { id, files, is_truncated }
                });
                Ok(())
            }
            // Runs up to the timeout; the requests behind it go on meanwhile.
            Request::RunShell { cwd, command } => {
                self.answer_later(move || match shell::run(&cwd, &command) {
                    Ok(run) => Event::ShellResult {
                        id,
                        stdout: run.stdout,
                        stderr: run.stderr,
                        code: run.code,
                        duration_ms: run.duration_ms,
                        is_timed_out: run.is_timed_out,
                    },
                    Err(err) => Event::Error { id, tab: None, message: err.to_string() },
                });
                Ok(())
            }
            Request::Control { tab, request } => self.control_for_app(id, tab, request),
            Request::RewindPoints { profile, session_id } => {
                self.answer_later(move || match rewind_points(profile, &session_id) {
                    Ok(points) => Event::RewindPoints { id, points },
                    Err(err) => Event::Error { id, tab: None, message: err.to_string() },
                });
                Ok(())
            }
            Request::Background { tab, tool_use_id } => {
                let mut request = json!({ "subtype": "background_tasks" });
                if let Some(tool_use_id) = tool_use_id {
                    request["tool_use_id"] = Value::String(tool_use_id);
                }
                self.control(&tab, request)
            }
            Request::Configure { tab, permission_mode, model, effort } => self.configure(id, &tab, permission_mode, model, effort),
            Request::FileDiff { cwd, path } => {
                self.answer_later(move || Event::FileDiff { id, answer: file_diff::file_diff(&cwd, &path) });
                Ok(())
            }
            Request::ChatImage { profile, session_id, message_id, cwd, path } => {
                self.answer_later(move || match chat_image(profile, session_id.as_deref(), message_id.as_deref(), &cwd, &path) {
                    Ok(image) => Event::ChatImage { id, media_type: image.media_type, data: image.data },
                    Err(err) => Event::Error { id, tab: None, message: err.to_string() },
                });
                Ok(())
            }
            Request::ProfileDefaults { profile } => profile_dir(profile)
                .map(|dir| self.emit(&Event::ProfileDefaults { id, defaults: profile_defaults::read(&dir) })),
            Request::MergeIntoPreview { worktree } => {
                self.merge_into_preview(id, worktree);
                Ok(())
            }
            Request::RemoveWorktree { worktree, dry_run } => {
                self.remove_worktree(id, worktree, dry_run);
                Ok(())
            }
            Request::TidyWorktree { tab, cwd, is_own_folder } => {
                self.tidy_worktree(id, tab, cwd, is_own_folder);
                Ok(())
            }
        };
        if let Err(err) = outcome {
            self.emit(&Event::Error { id, tab, message: err.to_string() });
        }
    }

    /// Answers on its own thread: Anthropic or a first scan of the transcripts can take seconds,
    /// and a remote client's requests (sending a message, stopping a tab) must not wait for it.
    fn in_background(
        self: &Arc<Self>,
        answer: impl FnOnce(&Self, Vec<catalog::Profile>) -> Event + Send + 'static,
    ) -> Result<(), DaemonError> {
        let home = home().ok_or(DaemonError::NoHome)?;
        let daemon = Arc::clone(self);
        self.answer_later(move || answer(&daemon, catalog::profiles(&home)));
        Ok(())
    }

    /// Computes the answer on its own thread and emits it from there.
    pub(crate) fn answer_later(self: &Arc<Self>, answer: impl FnOnce() -> Event + Send + 'static) {
        let daemon = Arc::clone(self);
        thread::spawn(move || daemon.emit(&answer()));
    }

    pub(crate) fn start(self: &Arc<Self>, id: Option<u64>, mut params: StartParams) -> Result<(), DaemonError> {
        let _starting = self.starting();
        // A device that was away may still send a prompt to a tab removed elsewhere.
        self.refuse_if_closed(&params.tab)?;
        // A reloaded window or a reconnected app asks again for a tab that never stopped: report
        // the running session with its state instead of failing.
        if let Some(attached) = self.attach_running(id, &params) {
            return attached;
        }
        if let Some(plan) = params.worktree.take() {
            return self.start_in_worktree(id, params, plan);
        }
        let (params, session_id) = session_to_start(params);
        // A chat moved as a new one picks its note up again until a turn went through.
        let handoff = handoff_store::load(&session_id).map_or(handoff::Phase::None, handoff::Phase::Note);
        let program = claude::find_claude()?;
        let generation = claude::generation_of(&program);
        let title = self.titles.get(&session_id);
        let mut child = claude::command(&program, &params, &session_id, generation, title.as_deref()).spawn()?;
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let tab = params.tab.clone();
        let (profile, account) = catalog::account_of(params.profile.clone());
        let cwd = params.cwd.clone();
        let replayable = Arc::new(Mutex::new(Replayable::default()));
        let session = Session {
            stdin: child.stdin.take(),
            child,
            session_id: session_id.clone(),
            is_working: false,
            working_since: 0,
            result_at: 0,
            clearing: None,
            params,
            rate: None,
            limit: LimitState::None,
            waiting_until: None,
            queue: Vec::new(),
            warned_for: None,
            is_handling_limit: false,
            in_flight: Vec::new(),
            is_draining: false,
            configuring: Vec::new(),
            replayable: Arc::clone(&replayable),
            handoff,
            is_login_retry: false,
        };
        // A removal that came while this start was under way still wins.
        if let Err(err) = self.refuse_if_closed(&tab) {
            let mut session = session;
            let _ = shell::kill_with_tree(&mut session.child);
            return Err(err);
        }
        self.sessions().insert(tab.clone(), session);
        // Lists the commands, skills and models and makes Claude ready for control requests.
        self.control(&tab, json!({ "subtype": "initialize" }))?;
        self.emit(&Event::Started { id, tab: tab.clone(), session_id, working: false, profile, account, cwd });
        if let Some(stderr) = stderr {
            let daemon = Arc::clone(self);
            let tab = tab.clone();
            thread::spawn(move || {
                for text in BufReader::new(stderr).lines().map_while(Result::ok) {
                    daemon.emit(&Event::Stderr { tab: tab.clone(), text });
                }
            });
        }
        if let Some(stdout) = stdout {
            let daemon = Arc::clone(self);
            thread::spawn(move || daemon.pump(&tab, stdout, &replayable));
        }
        Ok(())
    }

    /// Claude's lines in order, with the pieces of one streamed block merged (`stream_coalesce`).
    fn pump(self: &Arc<Self>, tab: &str, stdout: impl io::Read + Send + 'static, replayable: &Mutex<Replayable>) {
        let lines = read_lines(stdout);
        let mut coalescer = Coalescer::default();
        let mut last_reply = LastReply::default();
        loop {
            let next = match coalescer.due() {
                Some(due) => lines.recv_timeout(due.saturating_duration_since(Instant::now())),
                None => lines.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match next {
                Ok(event) => coalescer.push(event, Instant::now()).for_each(|event| self.take_line(tab, event, replayable, &mut last_reply)),
                // Claude paused: what it streamed so far goes out without waiting for more.
                Err(RecvTimeoutError::Timeout) => coalescer.flush().into_iter().for_each(|event| self.take_line(tab, event, replayable, &mut last_reply)),
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        if let Some(event) = coalescer.flush() {
            self.take_line(tab, event, replayable, &mut last_reply);
        }
        self.end_tab(tab);
    }

    fn take_line(self: &Arc<Self>, tab: &str, mut event: Value, replayable: &Mutex<Replayable>, last_reply: &mut LastReply) {
        if let Some(answer) = self.waiting_control(&event) {
            // A waiter that timed out has nobody left to tell.
            let _ = answer.send(event["response"].clone());
            return;
        }
        let message = chat::message_from(&event);
        if let Some(message) = &message {
            last_reply.note(message);
        }
        // Before anything reads the result: the limits and the app both go by its `is_error`.
        if let Some(sent) = last_reply.settle(&mut event) {
            false_failure::log(tab, sent);
        }
        // From taking the line in through its emit, see `attach`. A merged delta is taken in here,
        // not when its pieces were read: an app attaching meanwhile would get them twice.
        let mut replayable = attach::locked(replayable);
        self.with_session(tab, |session| track_turn(session, &event));
        replayable.track(&event);
        self.observe_limits(tab, &event);
        if let Some(commands) = commands::commands_in(&event) {
            replayable.commands = Some(commands.clone());
            self.emit(&Event::Commands { tab: tab.to_string(), commands });
        }
        if let Some(models) = models::models_in(&event) {
            replayable.models = Some(models.clone());
            self.emit(&Event::Models { tab: tab.to_string(), models });
        }
        self.settle_setting(tab, &event);
        let is_turn_end = event["type"] == "result";
        // Messages arrive parsed, everything else (deltas, results, permission asks) raw.
        match message {
            Some(message) => {
                if message.role == chat::Role::Assistant {
                    replayable.partial.finish_block();
                }
                self.emit(&Event::Message { tab: tab.to_string(), message })
            }
            None if is_subagent_stream(&event) => {}
            None => self.emit(&Event::Claude { tab: tab.to_string(), event }),
        }
        // Reads the transcript, so after the lock an attaching app waits on.
        drop(replayable);
        if is_turn_end {
            self.name_untitled(tab);
        }
    }

    /// Claude's stdout closed: the tab is gone.
    fn end_tab(&self, tab: &str) {
        // Taken out first so the wait below does not hold the lock for other tabs.
        let session = self.sessions().remove(tab);
        // After the session: a control request arriving now finds no tab instead of waiting on a
        // dead pipe. The senders go with them, so each waiter hears that Claude is gone.
        self.controls().retain(|_, pending| pending.tab != tab);
        let code = session
            .and_then(|mut session| {
                self.answer_unsettled(tab, std::mem::take(&mut session.configuring));
                self.carry_queue(tab, &mut session);
                session.child.wait().ok()
            })
            .and_then(|status| status.code());
        self.emit(&Event::Exited { tab: tab.to_string(), code });
        // Only now may a move start Claude again: the app must see this exit before the new start.
        self.moving().remove(tab);
    }

    fn tab_infos(&self) -> Vec<TabInfo> {
        let sessions: Vec<_> = self
            .sessions()
            .iter()
            .map(|(tab, session)| (tab.clone(), session.session_id.clone(), session.params.clone()))
            .collect();
        // Outside the lock: naming the account and the session reads files.
        sessions
            .into_iter()
            .map(|(tab, session_id, params)| {
                // The profile as the app started it (`None` for the default), as `start` takes it again.
                let (_, account) = catalog::account_of(params.profile.clone());
                // Haiku's title first, as `recent` names the session; else the transcript's.
                let title = self.titles.get(&session_id).or_else(|| {
                    find_transcript(params.profile.clone(), &session_id).ok().flatten().and_then(|path| catalog::title_of(&path))
                });
                let StartParams { cwd, profile, model, permission_mode, effort, is_fresh, .. } = params;
                TabInfo { tab, session_id, title, cwd, profile, account, model, permission_mode, effort, is_fresh }
            })
            .collect()
    }

    pub(crate) fn moving(&self) -> MutexGuard<'_, HashSet<String>> {
        self.moving.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn control(&self, tab: &str, request: Value) -> Result<(), DaemonError> {
        self.write_control(tab, &self.next_request_id(), request)
    }

    pub(crate) fn next_request_id(&self) -> String {
        format!("agentd-{}", self.next_request.fetch_add(1, Ordering::Relaxed))
    }

    pub(crate) fn write_control(&self, tab: &str, request_id: &str, request: Value) -> Result<(), DaemonError> {
        self.write(tab, &json!({ "type": "control_request", "request_id": request_id, "request": request }))
    }

    /// Sends the app's control request and answers with Claude's response on its own thread.
    fn control_for_app(self: &Arc<Self>, id: Option<u64>, tab: String, request: Value) -> Result<(), DaemonError> {
        let request_id = self.next_request_id();
        let subtype = request["subtype"].as_str().unwrap_or("control").to_string();
        let is_remote_off = subtype == "remote_control" && request["enabled"] == false;
        let (answer, answered) = mpsc::channel();
        // Registered before writing: Claude may answer before `write` returns.
        self.controls().insert(request_id.clone(), PendingControl { tab: tab.clone(), answer });
        if let Err(err) = self.write_control(&tab, &request_id, request) {
            self.controls().remove(&request_id);
            return Err(err);
        }
        let daemon = Arc::clone(self);
        thread::spawn(move || {
            let event = match answered.recv_timeout(CONTROL_WAIT) {
                Ok(response) => {
                    if is_remote_off && response["subtype"] == "success" {
                        daemon.end_remote_control(&tab);
                    }
                    control_event(id, tab, response)
                }
                Err(RecvTimeoutError::Timeout) => {
                    daemon.controls().remove(&request_id);
                    Event::Error { id, tab: None, message: format!("Claude in tab {tab} did not answer {subtype} in time") }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let message = format!("Claude in tab {tab} exited before answering {subtype}");
                    Event::Error { id, tab: None, message }
                }
            };
            daemon.emit(&event);
        });
        Ok(())
    }

    /// Claude reports no `bridge_state` once Remote Control is off: every app hears it from here,
    /// and an app that attaches later is not told it is still on.
    fn end_remote_control(&self, tab: &str) {
        if let Some(replayable) = self.replayable_of(tab) {
            attach::locked(&replayable).bridge_state = None;
        }
        let event = json!({ "type": "system", "subtype": "bridge_state", "state": "off" });
        self.emit(&Event::Claude { tab: tab.to_string(), event });
    }

    /// The waiter of a control response the app asked for; other responses go to the app as they are.
    fn waiting_control(&self, event: &Value) -> Option<mpsc::Sender<Value>> {
        if event["type"] != "control_response" {
            return None;
        }
        let request_id = event["response"]["request_id"].as_str()?;
        self.controls().remove(request_id).map(|pending| pending.answer)
    }

    fn write(&self, tab: &str, message: &Value) -> Result<(), DaemonError> {
        let mut sessions = self.sessions();
        let stdin = sessions
            .get_mut(tab)
            .and_then(|session| session.stdin.as_mut())
            .ok_or_else(|| DaemonError::NoTab(tab.to_string()))?;
        writeln!(stdin, "{message}")?;
        stdin.flush()?;
        Ok(())
    }

    pub(crate) fn stop(&self, tab: &str) -> Result<(), DaemonError> {
        if self.stop_worktree_start(tab) {
            return Ok(());
        }
        let mut sessions = self.sessions();
        let session = sessions.get_mut(tab).ok_or_else(|| DaemonError::NoTab(tab.to_string()))?;
        session.stdin = None;
        Ok(())
    }

    /// Stops the tab's Claude if it still runs and tells every app the tab is gone.
    fn close(self: &Arc<Self>, id: Option<u64>, tab: String) -> Result<(), DaemonError> {
        match self.stop(&tab) {
            Ok(()) => self.end_if_lingering(&tab),
            // Stopped already, or never ran here: the other apps still show it.
            Err(DaemonError::NoTab(_)) => {}
            Err(err) => return Err(err),
        }
        {
            let mut closed = self.closed();
            closed.retain(|known| known != &tab);
            closed.push_back(tab.clone());
            if closed.len() > MAX_CLOSED {
                closed.pop_front();
            }
        }
        self.emit(&Event::Closed { id, tab: tab.clone() });
        if id.is_some() {
            self.emit(&Event::Closed { id: None, tab });
        }
        Ok(())
    }

    fn refuse_if_closed(&self, tab: &str) -> Result<(), DaemonError> {
        if !self.closed().iter().any(|closed| closed == tab) {
            return Ok(());
        }
        self.emit(&Event::Closed { id: None, tab: tab.to_string() });
        Err(DaemonError::Closed(tab.to_string()))
    }

    fn closed(&self) -> MutexGuard<'_, VecDeque<String>> {
        self.closed.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Ends the stopped Claude of `tab` once it idled `STOP_GRACE` without exiting; a turn still
    /// running finishes first, as a stop promises.
    fn end_if_lingering(self: &Arc<Self>, tab: &str) {
        let Some(pid) = self.with_session(tab, |session| session.child.id()) else { return };
        let (daemon, tab) = (Arc::clone(self), tab.to_string());
        thread::spawn(move || {
            let mut idle_since = Instant::now();
            loop {
                thread::sleep(LINGER_POLL);
                // A result agentd missed would keep the chat working, and this watcher waiting, for good.
                daemon.settle_missed_turn_end(&tab);
                // Gone, or another Claude runs in the tab by now: nothing left to end.
                let Some(is_working) = daemon.with_session(&tab, |session| (session.child.id() == pid).then_some(session.is_working)).flatten() else { return };
                if is_working {
                    idle_since = Instant::now();
                    continue;
                }
                if idle_since.elapsed() <= STOP_GRACE {
                    continue;
                }
                // Under the sessions lock, which holds the Child: its PID cannot be another process's yet.
                let ended = daemon.with_session(&tab, |session| (session.child.id() == pid).then(|| shell::kill_with_tree(&mut session.child)));
                if let Some(Some(Err(err))) = ended {
                    eprintln!("agentd: could not end the stopped Claude of tab {tab}: {err}");
                }
                return;
            }
        });
    }

    fn clear(&self, id: Option<u64>, tab: &str, session_id: &str) -> Result<(), DaemonError> {
        let replayable = self.replayable_of(tab).ok_or_else(|| DaemonError::NoTab(tab.to_string()))?;
        // Before the sessions lock, in the order the pump takes both.
        let mut replayable = attach::locked(&replayable);
        let (asks, is_working) = {
            let mut sessions = self.sessions();
            let session = sessions.get_mut(tab).ok_or_else(|| DaemonError::NoTab(tab.to_string()))?;
            // A tab restarted or switched account in between: its `/clear` would hit another chat.
            if session.session_id != session_id {
                return Err(DaemonError::SessionChanged { tab: tab.to_string(), expected: session_id.to_string() });
            }
            // Asked twice before Claude got to it: one `/clear` is on its way already.
            if session.clearing.is_some() {
                drop(sessions);
                self.emit(&Event::Cleared { id, tab: tab.to_string() });
                return Ok(());
            }
            session.clearing = Some(session_id.to_string());
            (std::mem::take(&mut replayable.asks), session.is_working)
        };
        drop(replayable);
        // Claude holds a queued `/clear` until the turn ends, and an open ask never ends it.
        for ask in asks {
            self.write(tab, &json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": ask["request_id"],
                    "response": { "behavior": "deny", "message": CLEAR_DENIAL, "interrupt": true } },
            }))?;
            // The other apps still show the card; the one that cleared drops it with the chat.
            if let Some(request_id) = ask["request_id"].as_str() {
                self.emit(&Event::PermissionResolved { tab: tab.to_string(), request_id: request_id.to_string() });
            }
        }
        if is_working {
            self.control(tab, json!({ "subtype": "interrupt" }))?;
        }
        let sent = self.write(tab, &json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "text", "text": "/clear" }] } }));
        if sent.is_err() {
            self.with_session(tab, |session| session.clearing = None);
        }
        sent?;
        self.emit(&Event::Cleared { id, tab: tab.to_string() });
        Ok(())
    }

    fn delete_session(&self, id: Option<u64>, profile: Option<PathBuf>, session_id: String) -> Result<(), DaemonError> {
        let home = home().ok_or(DaemonError::NoHome)?;
        let dir = profile_dir(profile)?;
        // Deleting under a running Claude would leave it writing into a file nobody lists.
        let is_running_here = self.sessions().values().any(|session| session.session_id == session_id);
        if is_running_here || live::running_session_ids(&dir).contains(&session_id) {
            return Err(DaemonError::SessionRunning(session_id));
        }
        let known: Vec<PathBuf> = catalog::profiles(&home).into_iter().map(|profile| profile.dir).collect();
        removal::delete_session(&dir, &known, &session_id)?;
        self.emit(&Event::Deleted { id, session_id });
        Ok(())
    }

    fn history(&self, id: Option<u64>, params: HistoryParams) -> Result<(), DaemonError> {
        // A fresh session has no transcript until its first prompt; any other session without
        // one was moved or deleted, and the app says so.
        let messages = match find_transcript(params.profile, &params.session_id)? {
            Some(path) => chat::parse_transcript(&std::fs::read_to_string(path)?),
            None if params.is_fresh => Vec::new(),
            None => return Err(DaemonError::NoTranscript(params.session_id)),
        };
        let (messages, has_more) = chat::page(&messages, params.before.as_deref(), params.limit);
        self.emit(&Event::History { id, messages, has_more });
        Ok(())
    }

    fn move_session(
        &self,
        id: Option<u64>,
        from: Option<PathBuf>,
        to: Option<PathBuf>,
        session_id: String,
        is_fresh: bool,
    ) -> Result<(), DaemonError> {
        let (from, to) = (profile_dir(from)?, profile_dir(to)?);
        // Two processes on one transcript lose messages, so a running session stays where it is.
        let is_running_here = self.sessions().values().any(|session| session.session_id == session_id);
        if is_running_here || live::running_session_ids(&from).contains(&session_id) {
            return Err(DaemonError::SessionRunning(session_id));
        }
        // A long chat goes on as a new one with a note, like a limit move (`limit_flow::restart_on`).
        let carried = session_move::carry_over(&from, &to, &session_id, is_fresh, None, None)?;
        self.inherit_title(&from, &session_id, &carried);
        self.emit(&Event::Moved { id, session_id: carried.session_id });
        Ok(())
    }

    pub(crate) fn with_session<R>(&self, tab: &str, change: impl FnOnce(&mut Session) -> R) -> Option<R> {
        self.sessions().get_mut(tab).map(change)
    }

    /// One user message to Claude; the turn runs from here.
    pub(crate) fn send_prompt(&self, tab: &str, content: &[Value]) -> Result<(), DaemonError> {
        self.send_stamped(tab, content, None)
    }

    fn send_stamped(&self, tab: &str, content: &[Value], uuid: Option<&str>) -> Result<(), DaemonError> {
        // Only a prompt that starts a turn carries the note. One sent into a running turn goes as it
        // is: that turn had the note already, and the app finds its message by the echo, which the
        // note in front would no longer match, so the chat would wait for it forever.
        let note = self
            .with_session(tab, |session| if session.is_working { None } else { session.handoff.note().map(str::to_string) })
            .flatten();
        let content = note.map_or_else(|| content.to_vec(), |note| handoff::prepend(&note, content));
        let mut message = json!({ "type": "user", "message": { "role": "user", "content": content } });
        if let Some(uuid) = uuid {
            message["uuid"] = Value::String(uuid.to_string());
        }
        self.write(tab, &message)?;
        self.with_session(tab, |session| {
            session.is_working = true;
            session.working_since = now_ms();
        });
        Ok(())
    }

    pub(crate) fn policy(&self) -> MutexGuard<'_, LimitPolicy> {
        self.policy.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// No Claude left and none on its way; a background server may exit once no app is connected
    /// either. Exiting during a restart would lose the chat and the messages waiting in it, and
    /// before an armed shutdown the shutdown.
    pub fn is_idle(&self) -> bool {
        // One lock at a time: a guard in a longer expression would live until its end.
        let is_shutdown_armed = self.power().is_shutdown_armed();
        !is_shutdown_armed && !self.is_starting() && self.sessions().is_empty()
    }

    /// A Claude is on its way that is in no other map yet.
    pub(crate) fn is_starting(&self) -> bool {
        let is_making_worktree = !self.creating_worktrees().is_empty();
        is_making_worktree || self.starting.load(Ordering::SeqCst) > 0
    }

    pub(crate) fn starting(&self) -> Starting<'_> {
        self.starting.fetch_add(1, Ordering::SeqCst);
        Starting(&self.starting)
    }

    pub(crate) fn title_waiting(&self) -> MutexGuard<'_, HashMap<String, Option<TitleRequest>>> {
        self.title_waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn controls(&self) -> MutexGuard<'_, HashMap<String, PendingControl>> {
        self.controls.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn creating_worktrees(&self) -> MutexGuard<'_, HashMap<String, bool>> {
        self.creating_worktrees.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn sessions(&self) -> MutexGuard<'_, HashMap<String, Session>> {
        // A panicked writer thread leaves the map intact; keep serving.
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub(crate) fn emit(&self, event: &Event) {
        // Events are plain data; serialising them cannot fail.
        let Ok(line) = serde_json::to_string(event) else { return };
        let mut out = self.out.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // If the dashboard is gone there is nobody left to tell.
        let _ = writeln!(out, "{line}").and_then(|()| out.flush());
    }
}

/// Claude's stdout parsed line by line on its own thread, so the pump can wait for a line and for
/// the merge window at once. The channel closes with stdout.
fn read_lines(stdout: impl io::Read + Send + 'static) -> mpsc::Receiver<Value> {
    let (sender, lines) = mpsc::sync_channel(QUEUED_LINES);
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let event = serde_json::from_str(&line).unwrap_or_else(|_| json!({ "type": "raw", "line": line }));
            if sender.send(event).is_err() {
                return;
            }
        }
    });
    lines
}

/// The session id Claude runs under, and whether it resumes it. A tab keeps its session id from
/// the start, but Claude writes the transcript only with the first message, and `claude --resume`
/// of such a session exits with "No conversation found"; a fresh one starts under the same id
/// instead. Any other session is resumed, so Claude reports a lost transcript itself.
fn session_to_start(params: StartParams) -> (StartParams, String) {
    let Some(id) = params.resume.clone() else {
        return (params, uuid::Uuid::new_v4().to_string());
    };
    if params.is_fresh && matches!(find_transcript(params.profile.clone(), &id), Ok(None)) {
        return (StartParams { resume: None, ..params }, id);
    }
    (params, id)
}

/// Claude Code answers `{subtype: success, response}` or `{subtype: error, error}`. A failure
/// answers only the request: an error event naming the tab means the tab failed, and the app then
/// takes back the prompts it sent there.
fn control_event(id: Option<u64>, tab: String, response: Value) -> Event {
    if response["subtype"] == "success" {
        return Event::ControlResult { id, tab, response: response["response"].clone() };
    }
    let message = response["error"].as_str().unwrap_or("Claude refused the control request").to_string();
    Event::Error { id, tab: None, message }
}

fn rewind_points(profile: Option<PathBuf>, session_id: &str) -> Result<Vec<rewind::RewindPoint>, DaemonError> {
    match find_transcript(profile, session_id)? {
        Some(path) => Ok(rewind::points(&std::fs::read_to_string(path)?)),
        None => Ok(Vec::new()),
    }
}

fn chat_image(
    profile: Option<PathBuf>,
    session_id: Option<&str>,
    message_id: Option<&str>,
    cwd: &str,
    path: &str,
) -> Result<chat_image::ChatImage, DaemonError> {
    let transcript = match session_id {
        Some(session_id) => find_transcript(profile, session_id)?,
        None => None,
    };
    let transcript = transcript.map(std::fs::read).transpose()?.unwrap_or_default();
    Ok(chat_image::read(path, cwd, &String::from_utf8_lossy(&transcript), message_id)?)
}

fn subagent_history(profile: Option<PathBuf>, session_id: &str) -> Result<Vec<subagents::SubagentTranscript>, DaemonError> {
    match find_transcript(profile, session_id)? {
        Some(path) => Ok(subagents::transcripts_beside(&path)?),
        None => Ok(Vec::new()),
    }
}

fn tab_of(request: &Request) -> Option<String> {
    match request {
        Request::Start(StartParams { tab, .. })
        | Request::Send { tab, .. }
        | Request::Interrupt { tab }
        | Request::Permission { tab, .. }
        | Request::Stop { tab }
        | Request::Close { tab }
        | Request::Clear { tab, .. }
        | Request::LimitMove { tab, .. }
        | Request::QueueRemove { tab, .. }
        | Request::QueueSend { tab }
        | Request::Background { tab, .. } => Some(tab.clone()),
        Request::Hello
        | Request::History(_)
        | Request::SubagentHistory { .. }
        | Request::Profiles
        | Request::Recent { .. }
        | Request::MoveSession { .. }
        | Request::DeleteSession { .. }
        | Request::CreateProfile { .. }
        | Request::Running
        | Request::Tabs
        | Request::Quota { .. }
        | Request::Usage { .. }
        | Request::Branch { .. }
        | Request::SetLimits { .. }
        | Request::Power
        | Request::SetKeepAwake { .. }
        | Request::SetShutdown { .. }
        | Request::ListFiles { .. }
        | Request::FileDiff { .. }
        | Request::ChatImage { .. }
        | Request::RunShell { .. }
        | Request::RewindPoints { .. }
        // A refused control request is no failure of the tab, see `control_event`.
        | Request::Control { .. }
        // Only the asker hears of a refused change; it is no notice of the chat.
        | Request::Configure { .. }
        | Request::ProfileDefaults { .. }
        | Request::MergeIntoPreview { .. }
        | Request::RemoveWorktree { .. }
        // The tab is closed already; nobody shows its notices any more.
        | Request::TidyWorktree { .. } => None,
    }
}

/// Keeps what an app attaching later needs: whether a turn runs, and the session it runs as.
fn track_turn(session: &mut Session, event: &Value) {
    // The mode Claude reports (`status` on every change, `init` per turn), also one it switched to
    // itself after a plan: a restart on another account starts Claude in it again.
    if event["type"] == "system" && event["parent_tool_use_id"].is_null() {
        if let Some(mode) = event["permissionMode"].as_str() {
            session.params.permission_mode = Some(mode.to_string());
        }
    }
    match event["type"].as_str() {
        Some("result") => {
            session.is_working = false;
            session.result_at = now_ms();
        }
        // `/clear` starts a new session in the same process; later checks and replays need its id.
        // A subagent's events carry its parent call and say nothing about the tab's session.
        Some("system") if event["subtype"] == "init" && event["parent_tool_use_id"].is_null() => {
            if let Some(id) = event["session_id"].as_str() {
                if session.clearing.as_deref().is_some_and(|old| old != id) {
                    session.clearing = None;
                }
                session.session_id = id.to_string();
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_not_idle_while_a_tab_moves_or_its_worktree_is_made() {
        let daemon = Daemon::new(io::sink());
        assert!(daemon.is_idle());

        // A move between the old Claude's exit and the new one's start.
        let moving = daemon.starting();
        assert!(!daemon.is_idle());
        drop(moving);
        assert!(daemon.is_idle());

        daemon.creating_worktrees().insert("t1".into(), false);
        assert!(!daemon.is_idle());
    }
}
