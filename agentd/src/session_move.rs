//! How a session reaches another profile: whole, or as a new chat with a handoff note. A long
//! chat moved whole makes the new account write the whole conversation into its cache again.

use std::path::Path;

use crate::catalog;
use crate::chat;
use crate::daemon::DaemonError;
use crate::handoff::{self, Facts};
use crate::handoff_store;
use crate::paths::find_transcript;
use crate::transfer;

/// The session to start on the target profile.
pub struct Carried {
    pub session_id: String,
    /// A new chat whose note waits in `handoff_store` for its first turn.
    pub is_new: bool,
}

/// Copies a short chat, hands a long one over as a new chat. `carried_note` is a note whose
/// first turn never went through (the target's login failed); it moves on as it is. Without a
/// `cwd` the folder Claude last worked in counts.
pub fn carry_over(from: &Path, to: &Path, session_id: &str, is_fresh: bool, cwd: Option<&Path>, carried_note: Option<String>) -> Result<Carried, DaemonError> {
    // The same folder under another name (a symlinked profile): the session is there already.
    if transfer::is_same_folder(from, to) {
        return Ok(Carried { session_id: session_id.to_string(), is_new: false });
    }
    let transcript = find_transcript(Some(from.to_path_buf()), session_id)?;
    let note = match (carried_note, &transcript) {
        (Some(note), _) => Some(note),
        (None, Some(path)) => note_for(path, from, to, cwd)?,
        (None, None) => None,
    };
    if let Some(note) = note {
        let new_id = uuid::Uuid::new_v4().to_string();
        handoff_store::save(&new_id, &note)?;
        return Ok(Carried { session_id: new_id, is_new: true });
    }
    // A new chat still without a transcript has nothing to copy.
    if !(is_fresh && transcript.is_none()) {
        transfer::copy_session(from, to, session_id)?;
    }
    Ok(Carried { session_id: session_id.to_string(), is_new: false })
}

/// Over `HANDOFF_FROM_TOKENS` a move would make the new account write the whole chat again.
pub fn is_long_chat(profile: &Path, session_id: &str) -> Result<bool, DaemonError> {
    let Some(path) = find_transcript(Some(profile.to_path_buf()), session_id)? else { return Ok(false) };
    let messages = chat::parse_transcript(&std::fs::read_to_string(path)?);
    Ok(handoff::context_tokens(&messages) >= handoff::HANDOFF_FROM_TOKENS)
}

/// The note for a long chat; `None` lets a short one move whole.
fn note_for(transcript: &Path, from: &Path, to: &Path, cwd: Option<&Path>) -> Result<Option<String>, DaemonError> {
    let text = std::fs::read_to_string(transcript)?;
    let messages = chat::parse_transcript(&text);
    if handoff::context_tokens(&messages) < handoff::HANDOFF_FROM_TOKENS {
        return Ok(None);
    }
    let label = |dir: &Path| catalog::account_of(Some(dir.to_path_buf())).1.unwrap_or_else(|| dir.display().to_string());
    let cwd = cwd.map(Path::to_path_buf).or_else(|| handoff::last_cwd(&text)).unwrap_or_default();
    let facts = Facts { from: label(from), to: label(to), transcript: transcript.to_path_buf(), cwd, settled_tasks: handoff::settled_tasks(&text) };
    Ok(Some(handoff::compose(&messages, &facts)))
}
