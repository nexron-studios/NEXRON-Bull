//! Claude Code 2.1.358 can end a turn that answered normally with `is_error: true` and the answer
//! as the result text (26.12.2026). Taken at its word, the app showed the whole answer again as an
//! error, and an answer that mentions a limit would have counted as a full account. A real failure
//! never repeats the reply: its text comes as a synthetic message, which `chat::message_from`
//! leaves out.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;

use chrono::Utc;
use serde_json::{json, Value};

use crate::chat::{Block, ChatMessage, Role};
use crate::limits;
use crate::paths::{home, APP_FOLDER};

const LOG_FILE: &str = "false-failures.log";

/// The text Claude wrote last in the running turn.
#[derive(Debug, Default)]
pub(crate) struct LastReply(Option<String>);

impl LastReply {
    pub(crate) fn note(&mut self, message: &ChatMessage) {
        if message.role != Role::Assistant {
            return;
        }
        let text = message.blocks.iter().rev().find_map(|block| match block {
            Block::Text { text } => Some(text),
            _ => None,
        });
        if let Some(text) = text {
            self.0 = Some(text.clone());
        }
    }

    /// Clears the error of a result that only repeats the reply. Returns the event as Claude sent
    /// it, for the log.
    pub(crate) fn settle(&mut self, event: &mut Value) -> Option<Value> {
        if event["type"] != "result" {
            return None;
        }
        let reply = self.0.take()?;
        let is_repeated = event["result"].as_str().is_some_and(|text| !text.trim().is_empty() && text.trim() == reply.trim());
        if !limits::is_failed_result(event) || !is_repeated {
            return None;
        }
        let sent = event.clone();
        event["is_error"] = json!(false);
        Some(sent)
    }
}

/// Keeps what Claude sent in `~/.nexron-chat/false-failures.log`, one JSON line each, to find out
/// why it does this.
pub(crate) fn log(tab: &str, event: Value) {
    let Some(home) = home() else { return };
    if let Err(err) = append(&home.join(APP_FOLDER), tab, event) {
        eprintln!("agentd: could not log the false failure of tab {tab}: {err}");
    }
}

fn append(dir: &Path, tab: &str, mut event: Value) -> io::Result<()> {
    // The transcript has the answer and the tool inputs already.
    if let Some(fields) = event.as_object_mut() {
        fields.remove("result");
    }
    if let Some(denials) = event["permission_denials"].as_array() {
        event["permission_denials"] = denials.iter().map(|denial| denial["tool_name"].clone()).collect();
    }
    fs::create_dir_all(dir)?;
    // shortcut: the file is never trimmed, add a size limit if this turns out to be frequent.
    let mut file = OpenOptions::new().create(true).append(true).open(dir.join(LOG_FILE))?;
    writeln!(file, "{}", json!({ "at": Utc::now().to_rfc3339(), "tab": tab, "event": event }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(blocks: Vec<Block>) -> LastReply {
        let mut last = LastReply::default();
        last.note(&ChatMessage { uuid: "a1".into(), role: Role::Assistant, at: None, blocks, usage: None, is_mid_turn: false });
        last
    }

    fn failed(text: &str) -> Value {
        json!({ "type": "result", "subtype": "success", "is_error": true, "result": text })
    }

    #[test]
    fn keeps_a_failure_that_says_something_else_than_the_reply() {
        let mut event = failed("API Error: 500");
        assert_eq!(reply(vec![Block::Text { text: "Fertig.".into() }]).settle(&mut event), None);
        assert_eq!(event["is_error"], true);
    }

    #[test]
    fn keeps_a_failure_of_a_turn_without_a_reply() {
        let mut event = failed("API Error: 500");
        assert_eq!(LastReply::default().settle(&mut event), None);
        assert_eq!(event["is_error"], true);
    }

    #[test]
    fn forgets_the_reply_with_the_turn() {
        let mut last = reply(vec![Block::Text { text: "Fertig.".into() }]);
        last.settle(&mut json!({ "type": "result", "is_error": false, "result": "Fertig." }));
        let mut next = failed("Fertig.");
        assert_eq!(last.settle(&mut next), None);
        assert_eq!(next["is_error"], true);
    }
}
