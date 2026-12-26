//! Names a chat after each message the user sends (see `titles`): asks Haiku on its own thread,
//! keeps the answer by session id and tells the app.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::catalog;
use crate::claude;
use crate::daemon::Daemon;
use crate::paths::find_transcript;
use crate::protocol::Event;
use crate::session_move::Carried;
use crate::titles;

/// One message to name: the session it went to, its account and its text.
pub(crate) struct TitleRequest {
    session_id: String,
    profile: Option<PathBuf>,
    cwd: PathBuf,
    text: String,
}

impl<W: Write + Send + 'static> Daemon<W> {
    /// After a message reached the tab's Claude. At most one Haiku call runs per tab: messages
    /// sent meanwhile wait, and only the newest of them is named once the call is done. So quick
    /// messages cost one call more, not one each, and every title that arrives is the newest.
    pub(crate) fn retitle(self: &Arc<Self>, tab: &str, content: &[Value]) {
        let Some(text) = titles::request_text(content) else { return };
        // Mid `/clear` the session id is still the old chat's; its title must not change.
        let Some(Some((session_id, profile, cwd))) = self.with_session(tab, |session| {
            (!session.is_clearing())
                .then(|| (session.session_id.clone(), session.params.profile.clone(), session.params.cwd.clone()))
        }) else {
            return;
        };
        let request = TitleRequest { session_id, profile, cwd, text };
        {
            let mut waiting = self.title_waiting();
            if let Some(slot) = waiting.get_mut(tab) {
                *slot = Some(request);
                return;
            }
            waiting.insert(tab.to_string(), None);
        }
        let daemon = Arc::clone(self);
        let tab = tab.to_string();
        thread::spawn(move || {
            let mut request = request;
            loop {
                daemon.name(&tab, &request);
                let mut waiting = daemon.title_waiting();
                match waiting.get_mut(&tab).and_then(Option::take) {
                    Some(next) => request = next,
                    None => {
                        waiting.remove(&tab);
                        return;
                    }
                }
            }
        });
    }

    fn name(&self, tab: &str, request: &TitleRequest) {
        let previous = self.titles.get(&request.session_id);
        let Some(title) = titles::generate(request.profile.as_deref(), previous.as_deref(), &request.text) else { return };
        if previous.as_deref() == Some(title.as_str()) {
            return;
        }
        self.titles.set(&request.session_id, &title, now_ms());
        self.rename(tab, request, &title);
        self.emit(&Event::Title { tab: tab.to_string(), session_id: request.session_id.clone(), title });
    }

    /// Claude keeps the name it started with (`claude::chat_name`) until told otherwise; the
    /// Claude app shows it for Remote Control. `host`: a rename the user made, like `--name`.
    fn rename(&self, tab: &str, request: &TitleRequest, title: &str) {
        let is_same_session = self.with_session(tab, |session| session.session_id == request.session_id);
        if is_same_session != Some(true) {
            return;
        }
        let name = claude::chat_name(&request.cwd, &request.session_id, Some(title));
        let rename = json!({ "subtype": "rename_session", "title": name, "source": "host" });
        if let Err(err) = self.control(tab, rename) {
            eprintln!("agentd: chat not renamed: {err}");
        }
    }

    /// A long chat goes on under a new session id after an account move; it is still the same chat
    /// and keeps its title. One Haiku never named takes what the lists showed for it.
    pub(crate) fn inherit_title(&self, from: &Path, session_id: &str, carried: &Carried) {
        if !carried.is_new {
            return;
        }
        let title = self.titles.get(session_id).or_else(|| transcript_title(Some(from.to_path_buf()), session_id));
        if let Some(title) = title {
            self.titles.set(&carried.session_id, &title, now_ms());
        }
    }

    /// `retitle` names a chat after the messages Bull sends. One that gets its prompts from outside
    /// (the Claude app over Remote Control) would stay unnamed in every app: when a turn ends it
    /// takes what the lists show for it. A message sent through Bull later names it as usual.
    pub(crate) fn name_untitled(&self, tab: &str) {
        // A title call under way brings the better name; this one would only flash before it.
        if self.title_waiting().contains_key(tab) {
            return;
        }
        let Some((session_id, profile)) = self.with_session(tab, |session| (session.session_id.clone(), session.params.profile.clone())) else {
            return;
        };
        if self.titles.get(&session_id).is_some() {
            return;
        }
        let Some(title) = transcript_title(profile, &session_id) else { return };
        self.titles.set(&session_id, &title, now_ms());
        self.emit(&Event::Title { tab: tab.to_string(), session_id, title });
    }

    /// The title of a running tab, sent again to an app that attaches.
    pub(crate) fn replay_title(&self, tab: &str, session_id: &str) {
        match self.titles.get(session_id) {
            Some(title) => self.emit(&Event::Title { tab: tab.to_string(), session_id: session_id.to_string(), title }),
            // A chat fed from outside that rests would stay unnamed until its next turn ends.
            None => self.name_untitled(tab),
        }
    }
}

/// What the lists show for a session Haiku never named: Claude's own title, else the first prompt.
fn transcript_title(profile: Option<PathBuf>, session_id: &str) -> Option<String> {
    let transcript = find_transcript(profile, session_id).ok().flatten()?;
    titles::clean(&catalog::title_of(&transcript)?)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| u64::try_from(since.as_millis()).unwrap_or(u64::MAX))
}
