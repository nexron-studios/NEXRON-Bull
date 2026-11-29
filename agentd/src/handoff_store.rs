//! Handoff notes on disk, by the session id of the new chat, until its first turn went through.
//! A stopped tab, a failed start or an agentd restart must not lose the only link to the old
//! conversation: the next start of that session id picks the note up again.

use std::fs;
use std::io;
use std::path::PathBuf;

use crate::paths::{home, APP_FOLDER};

const FOLDER: &str = "handoffs";

pub fn save(session_id: &str, note: &str) -> io::Result<()> {
    let path = path_of(session_id).ok_or_else(|| io::Error::other("no home folder or an odd session id"))?;
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    fs::write(path, note)
}

pub fn load(session_id: &str) -> Option<String> {
    fs::read_to_string(path_of(session_id)?).ok()
}

pub fn remove(session_id: &str) {
    let Some(path) = path_of(session_id) else { return };
    if let Err(err) = fs::remove_file(path) {
        if err.kind() != io::ErrorKind::NotFound {
            eprintln!("agentd: could not remove the handoff note of {session_id}: {err}");
        }
    }
}

/// Session ids come from the app; only a plain id may name a file.
fn path_of(session_id: &str) -> Option<PathBuf> {
    let is_plain = !session_id.is_empty() && session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    is_plain.then(|| home()).flatten().map(|home| home.join(APP_FOLDER).join(FOLDER).join(format!("{session_id}.md")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_session_id_that_leaves_the_folder() {
        assert!(path_of("../../secret").is_none());
        assert!(path_of("").is_none());
        assert!(path_of("1b2c955d-1bb2-4130-b6b4-2371cdfa5ac0").is_some_and(|path| path.ends_with("1b2c955d-1bb2-4130-b6b4-2371cdfa5ac0.md")));
    }
}
