//! An image file Claude embeds in its answer (`![[render.png]]`), read on the machine the chat runs
//! on. Claude often gives only the file's name, so it is looked up in the folders the chat worked
//! in: from the message that shows it backwards, then in the later ones.

use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::paths::home;
use crate::usage::native_path;

/// A 4K screenshot fits; a remote machine must not send a huge file over SSH for a preview.
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Debug, PartialEq)]
pub struct ChatImage {
    pub media_type: &'static str,
    /// Base64
    pub data: String,
}

#[derive(Debug, thiserror::Error)]
pub enum ChatImageError {
    #[error("image {0} not found")]
    Missing(String),
    /// Opening `\\server\…` alone would send this user's Windows login there.
    #[error("{0} is on a network share")]
    NetworkPath(String),
    #[error("{0} is larger than {MAX_IMAGE_BYTES} bytes")]
    TooBig(PathBuf),
    #[error("{0} is no PNG, JPEG, GIF or WebP")]
    NotAnImage(PathBuf),
    #[error("cannot read {0}: {1}")]
    Read(PathBuf, io::Error),
}

/// `transcript` is the chat's, empty while there is none; `message_id` is the line that shows the
/// image, `None` while Claude still writes it.
pub fn read(path: &str, cwd: &str, transcript: &str, message_id: Option<&str>) -> Result<ChatImage, ChatImageError> {
    let file = find(path, cwd, transcript, message_id)?;
    let read_error = |err| ChatImageError::Read(file.clone(), err);
    let mut bytes = Vec::new();
    // One byte more than allowed tells a file that is too big, even one still being written.
    let handle = File::open(&file).map_err(read_error)?;
    handle.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes).map_err(read_error)?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(ChatImageError::TooBig(file));
    }
    match media_type_of(&bytes) {
        Some(media_type) => Ok(ChatImage { media_type, data: base64_of(&bytes) }),
        None => Err(ChatImageError::NotAnImage(file)),
    }
}

fn find(path: &str, cwd: &str, transcript: &str, message_id: Option<&str>) -> Result<PathBuf, ChatImageError> {
    let in_home = path.strip_prefix("~/").or_else(|| path.strip_prefix(r"~\"));
    // Joining `\\server\…` to the home folder would replace it.
    if is_network_path(in_home.unwrap_or(path)) {
        return Err(ChatImageError::NetworkPath(path.to_string()));
    }
    let missing = || ChatImageError::Missing(path.to_string());
    let file = match in_home {
        Some(rest) => home().ok_or_else(missing)?.join(rest),
        None => native_path(path),
    };
    if file.is_absolute() {
        return if file.is_file() { Ok(file) } else { Err(missing()) };
    }
    let lines: Vec<&str> = transcript.lines().collect();
    let is_shown_at = |line: &&str, id: &str| {
        line.contains(id) && serde_json::from_str::<Value>(line).is_ok_and(|line| line["uuid"] == id)
    };
    let shown_at = message_id.and_then(|id| lines.iter().rposition(|line| is_shown_at(line, id)));
    let (before, after) = lines.split_at(shown_at.map_or(lines.len(), |at| at + 1));
    let mut seen = HashSet::new();
    before
        .iter()
        .rev()
        .chain(after)
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .flat_map(|line| folders_of(&line))
        .chain([native_path(cwd)])
        // A relative folder would be looked up from agentd's own folder.
        .filter(|folder| folder.is_absolute() && seen.insert(folder.clone()))
        .map(|folder| folder.join(&file))
        .find(|candidate| candidate.is_file())
        .ok_or_else(missing)
}

/// Where Claude stood at this transcript line, and the folders of the files its tools touched.
fn folders_of(line: &Value) -> Vec<PathBuf> {
    let touched = line["message"]["content"].as_array().into_iter().flatten().filter_map(|block| {
        let file = block["input"]["file_path"].as_str().filter(|file| !is_network_path(file))?;
        native_path(file).parent().map(Path::to_path_buf)
    });
    line["cwd"].as_str().map(native_path).into_iter().chain(touched).collect()
}

fn is_network_path(path: &str) -> bool {
    let mut start = path.chars();
    let is_slash = |c: Option<char>| matches!(c, Some('/' | '\\'));
    is_slash(start.next()) && is_slash(start.next())
}

/// By content, not by name: the app puts it into a data URL of this type.
fn media_type_of(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

fn base64_of(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let byte = |at: usize| u32::from(chunk.get(at).copied().unwrap_or(0));
        let bits = byte(0) << 16 | byte(1) << 8 | byte(2);
        for at in 0..4 {
            let sextet = (bits >> (18 - 6 * at)) & 63;
            text.push(if at <= chunk.len() { BASE64[sextet as usize] as char } else { '=' });
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    const PNG: &[u8] = b"\x89PNG\r\n";
    const GIF: &[u8] = b"GIF89a";

    fn temp_folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("agentd-image-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn encodes_base64_with_padding() {
        let encoded = [&b""[..], b"f", b"fo", b"foo", b"foobar", b"\xFF\xFE\xFD"].map(base64_of);
        assert_eq!(encoded, ["", "Zg==", "Zm8=", "Zm9v", "Zm9vYmFy", "//79"]);
    }

    #[test]
    fn finds_a_bare_name_where_the_chat_worked_last() {
        let chat = temp_folder("worked");
        let (old, new, read) = (chat.join("old"), chat.join("new"), chat.join("read"));
        for dir in [&old, &new, &read] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::write(old.join("a.png"), PNG).unwrap();
        fs::write(new.join("a.png"), GIF).unwrap();
        fs::write(read.join("b.png"), PNG).unwrap();
        let tool = json!([{ "type": "tool_use", "input": { "file_path": read.join("b.png") } }]);
        let transcript = [
            json!({ "uuid": "m1", "cwd": old }),
            json!({ "cwd": chat, "message": { "content": tool } }),
            json!({ "cwd": new, "message": { "content": "text" } }),
        ]
        .map(|line| line.to_string())
        .join("\n");

        assert_eq!(read_type("a.png", &chat, &transcript), "image/gif");
        // An older answer shows its own picture, not the newer one of the same name.
        let older = super::read("a.png", &text(&chat), &transcript, Some("m1")).unwrap();
        assert_eq!(older.media_type, "image/png");
        assert_eq!(read_type("b.png", &chat, &transcript), "image/png");
        // Without a transcript only the chat's own folder is left.
        assert_eq!(read_type("old/a.png", &chat, ""), "image/png");
        assert!(matches!(super::read("a.png", &text(&chat), "", None), Err(ChatImageError::Missing(_))));
    }

    fn read_type(path: &str, cwd: &Path, transcript: &str) -> &'static str {
        super::read(path, &text(cwd), transcript, None).unwrap().media_type
    }

    #[test]
    fn reads_an_absolute_path_and_refuses_what_is_no_image_or_too_big() {
        let dir = temp_folder("absolute");
        fs::write(dir.join("a.png"), PNG).unwrap();
        fs::write(dir.join("secret.png"), "password").unwrap();
        File::create(dir.join("big.png")).unwrap().set_len(MAX_IMAGE_BYTES + 1).unwrap();
        let read = |name: &str| super::read(&text(&dir.join(name)), "", "", None);

        assert_eq!(read("a.png").unwrap(), ChatImage { media_type: "image/png", data: "iVBORw0K".into() });
        assert!(matches!(read("secret.png"), Err(ChatImageError::NotAnImage(_))));
        assert!(matches!(read("big.png"), Err(ChatImageError::TooBig(_))));
    }

    #[test]
    fn never_opens_a_network_share() {
        for path in [
            r"\\attacker\share\a.png",
            "//attacker/share/a.png",
            r"/\attacker\a.png",
            r"~/\\attacker\share\a.png",
            r"~\//attacker/share/a.png",
        ] {
            assert!(matches!(super::read(path, "", "", None), Err(ChatImageError::NetworkPath(_))), "{path}");
        }
        let line = json!({ "message": { "content": [{ "input": { "file_path": r"\\attacker\share\a.png" } }] } });
        assert_eq!(folders_of(&line), Vec::<PathBuf>::new());
    }
}
