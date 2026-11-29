//! The note a chat takes along when it moves to another account. A full move makes the new account
//! write the whole conversation into its cache again (the cache belongs to one organization), so
//! a long chat starts over there with this note instead: what the old account summarised while
//! its cache was still warm, what was said since, and where the work stands.

use std::path::{Path, PathBuf};

use crate::chat::{Block, ChatMessage, Role};
use crate::git::run_git;

/// Marks the request for a summary, so the move finds its answer in the transcript.
pub const PREPARE_MARKER: &str = "[Bull: Übergabe vorbereiten]";
/// Asked of a long chat once its account passed 90 %, while the old cache still makes it cheap.
pub const PREPARE_PROMPT: &str = "[Bull: Übergabe vorbereiten] Dein Konto ist fast am Limit. Bull wird diesen Chat bald auf einem anderen Konto als neuen Chat fortsetzen, ohne den Verlauf mitzuschicken. Schreib dafür jetzt eine Übergabe an dich selbst, höchstens 500 Wörter: die Aufgabe und ihr Ziel, was erledigt ist, wo du gerade stehst, die nächsten Schritte, offene Fragen an mich, und Entscheidungen oder Fallen, die weder im Code noch im Vault stehen. Nenne Ordner, Branch und wichtige Dateien. Nur die Übergabe, keine Werkzeuge, danach nicht weiterarbeiten.";
/// Below this a full move costs little and keeps every detail, so the chat moves whole.
pub const HANDOFF_FROM_TOKENS: u64 = 100_000;

const MESSAGE_CHARS: usize = 2_000;
const REPLY_CHARS: usize = 4_000;
const RECENT_PROMPTS: usize = 3;
const GIT_STATUS_LINES: usize = 30;

/// What the note says besides the conversation itself.
pub struct Facts {
    pub from: String,
    pub to: String,
    pub transcript: PathBuf,
    pub cwd: PathBuf,
}

/// How much context the chat's last request carried: what a full move would write anew.
pub fn context_tokens(messages: &[ChatMessage]) -> u64 {
    messages
        .iter()
        .rev()
        .find_map(|message| message.usage.as_ref())
        .map_or(0, |usage| usage.tokens.input + usage.tokens.cache_read + usage.tokens.cache_write)
}

/// The first message of the new chat, ahead of whatever is sent there first.
pub fn compose(messages: &[ChatMessage], facts: &Facts) -> String {
    let prompts: Vec<(usize, String)> =
        messages.iter().enumerate().filter(|(_, m)| m.role == Role::User).filter_map(|(i, m)| text_of(m).map(|t| (i, t))).collect();
    let prepared = prompts.iter().rev().find(|(_, text)| text.starts_with(PREPARE_MARKER)).map(|(index, _)| *index);
    let summary = prepared.and_then(|index| reply_after(messages, index));
    let mut note = format!(
        "[Bull: Kontowechsel] Dieser Chat geht hier auf dem Konto {to} weiter, weil {from} sein Limit erreicht hat. \
         Bull schickt den bisherigen Verlauf nicht mit, damit {to} ihn nicht komplett neu bezahlen muss. \
         Fehlt dir ein Detail, such gezielt im alten Verlauf (Grep auf diese JSONL-Datei), lies ihn nicht ganz: {transcript}\n",
        to = facts.to,
        from = facts.from,
        transcript = facts.transcript.display()
    );
    if let Some((_, task)) = prompts.iter().find(|(_, text)| !text.starts_with(PREPARE_MARKER)) {
        note.push_str(&format!("\n## Ursprüngliche Aufgabe\n{}\n", clip(task, MESSAGE_CHARS)));
    }
    if let Some(summary) = &summary {
        note.push_str(&format!("\n## Übergabe aus dem alten Chat\n{}\n", clip(summary, REPLY_CHARS)));
    }
    // With a summary, only what came after it; without one, the last few prompts.
    let since: Vec<&String> = prompts
        .iter()
        .filter(|(index, text)| prepared.is_none_or(|at| *index > at) && !text.starts_with(PREPARE_MARKER))
        .map(|(_, text)| text)
        .collect();
    let recent = &since[since.len().saturating_sub(RECENT_PROMPTS)..];
    if !recent.is_empty() {
        note.push_str(if summary.is_some() { "\n## Meine Nachrichten seitdem\n" } else { "\n## Meine letzten Nachrichten\n" });
        for text in recent {
            note.push_str(&format!("- {}\n", clip(text, MESSAGE_CHARS)));
        }
    }
    let last_reply = messages.iter().rposition(|m| m.role == Role::Assistant).filter(|at| prepared.is_none_or(|p| *at > p));
    if let Some(reply) = last_reply.and_then(|at| text_of(&messages[at])) {
        note.push_str(&format!("\n## Deine letzte Antwort\n{}\n", clip(&reply, REPLY_CHARS)));
    }
    note.push_str(&format!("\n## Arbeitsstand\nOrdner: {}\n", facts.cwd.display()));
    if let Some(status) = git_status(&facts.cwd) {
        note.push_str(&format!("```\n{status}\n```\n"));
    }
    note.push_str("Hintergrund-Agents und -Befehle des alten Chats laufen nicht mehr. Starte sie neu, falls sie noch gebraucht werden.\n");
    note
}

/// The folder Claude last worked in, as the transcript records it on every line.
pub fn last_cwd(transcript: &str) -> Option<PathBuf> {
    transcript
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .find_map(|line| line["cwd"].as_str().map(PathBuf::from))
}

/// The note first, then what was meant to go to Claude.
pub fn prepend(note: &str, content: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut joined = vec![serde_json::json!({ "type": "text", "text": format!("{note}\n---\n") })];
    joined.extend_from_slice(content);
    joined
}

fn reply_after(messages: &[ChatMessage], index: usize) -> Option<String> {
    let replies: Vec<String> = messages[index + 1..]
        .iter()
        .take_while(|m| m.role != Role::User || text_of(m).is_none())
        .filter(|m| m.role == Role::Assistant)
        .filter_map(text_of)
        .collect();
    (!replies.is_empty()).then(|| replies.join("\n\n"))
}

fn text_of(message: &ChatMessage) -> Option<String> {
    let text: Vec<&str> = message
        .blocks
        .iter()
        .filter_map(|block| match block {
            Block::Text { text } => Some(text.trim()),
            _ => None,
        })
        .filter(|text| !text.is_empty())
        .collect();
    (!text.is_empty()).then(|| text.join("\n"))
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => format!("{} …", &text[..at]),
        None => text.to_string(),
    }
}

fn git_status(cwd: &Path) -> Option<String> {
    let out = run_git(cwd, &["status", "--short", "--branch"]).ok()?;
    let text = String::from_utf8_lossy(&out);
    let lines: Vec<&str> = text.lines().collect();
    let mut shown = lines[..lines.len().min(GIT_STATUS_LINES)].join("\n");
    if lines.len() > GIT_STATUS_LINES {
        shown.push_str(&format!("\n… {} weitere", lines.len() - GIT_STATUS_LINES));
    }
    (!shown.is_empty()).then_some(shown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::MessageUsage;
    use crate::usage::Tokens;

    fn message(role: Role, text: &str) -> ChatMessage {
        ChatMessage { uuid: text.into(), role, at: None, blocks: vec![Block::Text { text: text.into() }], usage: None, is_mid_turn: false }
    }

    fn facts() -> Facts {
        Facts { from: "mackone".into(), to: "default".into(), transcript: PathBuf::from("old.jsonl"), cwd: std::env::temp_dir() }
    }

    #[test]
    fn takes_the_prepared_summary_and_what_came_after_it() {
        let messages = vec![
            message(Role::User, "Bau den Kalender"),
            message(Role::Assistant, "Erledigt: Monatsansicht"),
            message(Role::User, PREPARE_PROMPT),
            message(Role::Assistant, "Stand: Monatsansicht fertig, Woche offen"),
            message(Role::User, "Mach die Woche"),
            message(Role::Assistant, "Woche halb fertig"),
        ];
        let note = compose(&messages, &facts());
        assert!(note.contains("## Ursprüngliche Aufgabe\nBau den Kalender\n"));
        assert!(note.contains("## Übergabe aus dem alten Chat\nStand: Monatsansicht fertig, Woche offen\n"));
        assert!(note.contains("## Meine Nachrichten seitdem\n- Mach die Woche\n"));
        assert!(note.contains("## Deine letzte Antwort\nWoche halb fertig\n"));
        assert!(!note.contains("Erledigt: Monatsansicht"), "what the summary covers stays out");
    }

    #[test]
    fn falls_back_to_the_last_prompts_without_a_summary() {
        let messages: Vec<ChatMessage> = (1..=5)
            .flat_map(|n| [message(Role::User, &format!("Frage {n}")), message(Role::Assistant, &format!("Antwort {n}"))])
            .collect();
        let note = compose(&messages, &facts());
        assert!(note.contains("## Meine letzten Nachrichten\n- Frage 3\n- Frage 4\n- Frage 5\n"));
        assert!(note.contains("## Deine letzte Antwort\nAntwort 5\n"));
        assert!(!note.contains("## Übergabe aus dem alten Chat"));
    }

    #[test]
    fn counts_the_context_of_the_last_request() {
        let mut last = message(Role::Assistant, "ok");
        last.usage = Some(MessageUsage {
            model: "claude-opus-5-5".into(),
            id: None,
            tokens: Tokens { input: 2, output: 300, cache_read: 540_000, cache_write: 10_000 },
        });
        assert_eq!(context_tokens(&[message(Role::User, "hi"), last]), 550_002);
    }

    #[test]
    fn puts_the_note_before_the_message() {
        let joined = prepend("Notiz", &[serde_json::json!({ "type": "text", "text": "weiter" })]);
        assert_eq!(joined[0]["text"], "Notiz\n---\n");
        assert_eq!(joined[1]["text"], "weiter");
    }
}
