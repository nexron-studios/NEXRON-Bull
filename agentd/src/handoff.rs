//! The note a chat takes along when it moves to another account. A full move makes the new account
//! write the whole conversation into its cache again (the cache belongs to one organization), so
//! a long chat starts over there with this note instead: what the old account summarised while
//! its cache was still warm, what was said since, and where the work stands.

use std::path::{Path, PathBuf};

use crate::chat::{Block, ChatMessage, Role};
use crate::git::run_git;

/// Starts the note, so a later move finds an earlier note and the app can fold it away.
pub const NOTE_MARKER: &str = "[Bull: Kontowechsel]";
/// Marks the request for a summary, so the move finds its answer in the transcript.
pub const PREPARE_MARKER: &str = "[Bull: Übergabe vorbereiten]";
/// Asked of a long chat once its account passed 90 %, while the old cache still makes it cheap.
/// The app may send a held prompt in the same moment and Claude then reads both as one turn, so
/// the request says what to do with a second one.
pub const PREPARE_PROMPT: &str = "[Bull: Übergabe vorbereiten] Dein Konto ist fast am Limit. Bull setzt diesen Chat bald auf einem anderen Konto als neuen Chat fort, ohne den Verlauf mitzuschicken. Schreib dafür jetzt eine Übergabe an dich selbst, höchstens 500 Wörter, ohne Werkzeuge: die Aufgabe und ihr Ziel, was erledigt ist, wo du gerade stehst, die nächsten Schritte, offene Fragen an mich, und Entscheidungen oder Fallen, die weder im Code noch im Vault stehen. Nenne Ordner, Branch und wichtige Dateien. Kommt mit dieser Nachricht noch eine Anfrage von mir, bearbeite sie nach der Übergabe wie gewohnt; sonst hör nach der Übergabe auf.";
/// Below this a full move costs little and keeps every detail, so the chat moves whole.
pub const HANDOFF_FROM_TOKENS: u64 = 100_000;

const MESSAGE_CHARS: usize = 2_000;
const REPLY_CHARS: usize = 4_000;
const RECENT_PROMPTS: usize = 3;
const GIT_STATUS_LINES: usize = 30;

/// Where a chat stands with a move to another account.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum Phase {
    #[default]
    None,
    /// Its account passed 90 %: Claude writes a summary once the current turn ends.
    WantsSummary,
    /// A new chat on the other account: the note goes ahead of each prompt until a turn went through.
    Note(String),
}

impl Phase {
    pub fn note(&self) -> Option<&str> {
        match self {
            Self::Note(note) => Some(note),
            Self::None | Self::WantsSummary => None,
        }
    }
}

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
    let prompts = prompts_of(messages);
    let prepared = prompts.iter().rev().find(|prompt| prompt.text.starts_with(PREPARE_MARKER)).map(|prompt| prompt.index);
    let summary = prepared.and_then(|index| first_reply_after(messages, index));
    let sections = [
        earlier_note(messages),
        original_task(&prompts),
        summary.as_ref().map(|(_, text)| section("Übergabe aus dem alten Chat", &clip(text, REPLY_CHARS))),
        recent_prompts(&prompts, prepared),
        last_reply(messages, summary.as_ref().map(|(index, _)| *index)),
        Some(work_state(&facts.cwd)),
    ];
    let mut note = intro(facts);
    sections.into_iter().flatten().for_each(|text| note.push_str(&text));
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

struct Prompt {
    index: usize,
    text: String,
}

fn prompts_of(messages: &[ChatMessage]) -> Vec<Prompt> {
    messages
        .iter()
        .enumerate()
        .filter(|(_, message)| message.role == Role::User)
        .filter_map(|(index, message)| text_of(message).map(|text| Prompt { index, text }))
        .collect()
}

fn intro(facts: &Facts) -> String {
    format!(
        "{NOTE_MARKER} Dieser Chat geht hier auf dem Konto {to} weiter, weil {from} sein Limit erreicht hat. \
         Bull schickt den bisherigen Verlauf nicht mit, damit {to} ihn nicht komplett neu bezahlen muss. \
         Fehlt dir ein Detail, such gezielt im alten Verlauf (Grep auf diese JSONL-Datei), lies ihn nicht ganz: {transcript}\n",
        to = facts.to,
        from = facts.from,
        transcript = facts.transcript.display()
    )
}

/// A chat that already came over with a note keeps it: it holds the task and the older history.
fn earlier_note(messages: &[ChatMessage]) -> Option<String> {
    let note = messages.iter().filter(|m| m.role == Role::User).flat_map(|m| &m.blocks).find_map(|block| match block {
        Block::Text { text } => text.trim().strip_prefix(NOTE_MARKER),
        _ => None,
    })?;
    Some(section("Frühere Übergabe", &clip(note.trim().trim_end_matches("---").trim(), REPLY_CHARS)))
}

fn original_task(prompts: &[Prompt]) -> Option<String> {
    let task = prompts.iter().find(|prompt| !prompt.text.starts_with(PREPARE_MARKER))?;
    Some(section("Ursprüngliche Aufgabe", &clip(&task.text, MESSAGE_CHARS)))
}

/// With a summary, what came after it; without one, the last few prompts.
fn recent_prompts(prompts: &[Prompt], prepared: Option<usize>) -> Option<String> {
    let since: Vec<&Prompt> = prompts
        .iter()
        .filter(|prompt| prepared.is_none_or(|at| prompt.index > at) && !prompt.text.starts_with(PREPARE_MARKER))
        .collect();
    let recent = &since[since.len().saturating_sub(RECENT_PROMPTS)..];
    if recent.is_empty() {
        return None;
    }
    let lines: Vec<String> = recent.iter().map(|prompt| format!("- {}", clip(&prompt.text, MESSAGE_CHARS))).collect();
    let title = if prepared.is_some() { "Meine Nachrichten seitdem" } else { "Meine letzten Nachrichten" };
    Some(section(title, &lines.join("\n")))
}

/// The newest answer with text; a turn the limit cut often ends on a bare tool call. The summary
/// itself is already in the note.
fn last_reply(messages: &[ChatMessage], summary_at: Option<usize>) -> Option<String> {
    let (_, reply) = messages
        .iter()
        .enumerate()
        .rev()
        .take_while(|(index, _)| summary_at.is_none_or(|at| *index > at))
        .filter(|(_, message)| message.role == Role::Assistant)
        .find_map(|(index, message)| text_of(message).map(|text| (index, text)))?;
    Some(section("Deine letzte Antwort", &clip(&reply, REPLY_CHARS)))
}

fn work_state(cwd: &Path) -> String {
    let status = git_status(cwd).map(|status| format!("```\n{status}\n```\n")).unwrap_or_default();
    format!(
        "\n## Arbeitsstand\nOrdner: {}\n{status}Hintergrund-Agents und -Befehle des alten Chats laufen nicht mehr. Starte sie neu, falls sie noch gebraucht werden.\n",
        cwd.display()
    )
}

fn section(title: &str, body: &str) -> String {
    format!("\n## {title}\n{body}\n")
}

/// Claude's answer to the summary request: the first text after it.
fn first_reply_after(messages: &[ChatMessage], index: usize) -> Option<(usize, String)> {
    messages[index + 1..]
        .iter()
        .enumerate()
        .take_while(|(_, m)| m.role != Role::User || text_of(m).is_none())
        .filter(|(_, m)| m.role == Role::Assistant)
        .find_map(|(offset, m)| text_of(m).map(|text| (index + 1 + offset, text)))
}

/// The message's own text; an earlier note riding along with a prompt is not part of it.
fn text_of(message: &ChatMessage) -> Option<String> {
    let text: Vec<&str> = message
        .blocks
        .iter()
        .filter_map(|block| match block {
            Block::Text { text } => Some(text.trim()),
            _ => None,
        })
        .filter(|text| !text.is_empty() && !text.starts_with(NOTE_MARKER))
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

    fn tool_call() -> ChatMessage {
        let call = Block::ToolUse { id: "t1".into(), name: "Bash".into(), input: serde_json::json!({}) };
        ChatMessage { uuid: "tool".into(), role: Role::Assistant, at: None, blocks: vec![call], usage: None, is_mid_turn: false }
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
        assert!(note.starts_with(NOTE_MARKER));
        assert!(note.contains("## Ursprüngliche Aufgabe\nBau den Kalender\n"));
        assert!(note.contains("## Übergabe aus dem alten Chat\nStand: Monatsansicht fertig, Woche offen\n"));
        assert!(note.contains("## Meine Nachrichten seitdem\n- Mach die Woche\n"));
        assert!(note.contains("## Deine letzte Antwort\nWoche halb fertig\n"));
        assert!(!note.contains("Erledigt: Monatsansicht"), "what the summary covers stays out");
    }

    #[test]
    fn names_the_summary_once_when_the_move_follows_it_right_away() {
        let messages = vec![
            message(Role::User, "Bau den Kalender"),
            message(Role::User, PREPARE_PROMPT),
            message(Role::Assistant, "Stand: Woche offen"),
        ];
        let note = compose(&messages, &facts());
        assert_eq!(note.matches("Stand: Woche offen").count(), 1, "{note}");
        assert!(!note.contains("## Deine letzte Antwort"));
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
    fn takes_the_last_answer_with_text_when_the_limit_cut_a_tool_call() {
        let messages = vec![message(Role::User, "Bau den Kalender"), message(Role::Assistant, "Ich lese die Dateien"), tool_call()];
        assert!(compose(&messages, &facts()).contains("## Deine letzte Antwort\nIch lese die Dateien\n"));
    }

    #[test]
    fn keeps_an_earlier_note_apart_from_the_task() {
        let earlier = format!("{NOTE_MARKER} Dieser Chat geht hier weiter.\n\n## Ursprüngliche Aufgabe\nBau den Kalender\n\n---\n");
        let first = ChatMessage {
            uuid: "u1".into(),
            role: Role::User,
            at: None,
            blocks: vec![Block::Text { text: earlier }, Block::Text { text: "weiter".into() }],
            usage: None,
            is_mid_turn: false,
        };
        let note = compose(&[first, message(Role::Assistant, "Woche fertig")], &facts());
        assert!(note.contains("## Frühere Übergabe\nDieser Chat geht hier weiter.\n\n## Ursprüngliche Aufgabe\nBau den Kalender\n"), "{note}");
        assert!(note.contains("## Ursprüngliche Aufgabe\nweiter\n"));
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
