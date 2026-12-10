//! Files dragged onto the window. A native drop gives the window paths, not contents: images are
//! read here to become attachments, and a file for a chat on another machine is copied there,
//! since the path on this one means nothing to it.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::ipc::Response;

use crate::connections;
use crate::machine_os::MachineOs;
use crate::machines::{self, MachineEntry};
use crate::remote_call::{ask, ask_within, ssh};

/// Far above any image the composer takes; it only keeps a mistaken drop from filling memory.
const MAX_READ_BYTES: u64 = 64 * 1024 * 1024;
/// A file of some hundred MB over a slow link still arrives.
const COPY_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Below the user's home on the other machine, one folder per drop so equal names never clash.
const DROP_FOLDER: &str = ".nexron-chat/dropped";
/// Printed around a path, so what a shell profile prints first (conda, a greeting) is not taken
/// for it. A macro so `concat!` can use it.
macro_rules! path_marker {
    () => {
        "__bull_drop_folder__"
    };
}
const PATH_MARKER: &str = path_marker!();
/// cmd expands the variable even when PowerShell is the login shell and passes it on unchanged.
const WINDOWS_HOME_COMMAND: &str = concat!(
    "cmd /d /c echo ",
    path_marker!(),
    "%USERPROFILE%",
    path_marker!()
);
/// Every character a shell reads as plain text; scp before OpenSSH 9 hands the target to one.
const SAFE_NAME_PUNCTUATION: &str = ".-_";

#[derive(Debug, thiserror::Error)]
pub enum DropError {
    #[error("cannot read {0}: {1}")]
    Read(PathBuf, std::io::Error),
    #[error("{0} is larger than {MAX_READ_BYTES} bytes")]
    TooLarge(PathBuf),
    #[error("{0} is a folder; only files can be copied to another machine")]
    Folder(PathBuf),
    #[error(transparent)]
    Machine(#[from] machines::MachinesError),
    #[error("copying {0} to {1} failed: {2}")]
    Copy(PathBuf, String, String),
    #[error("the drop was cut off: {0}")]
    Interrupted(String),
}

impl serde::Serialize for DropError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// The bytes of a dropped image, for the composer to attach.
#[tauri::command]
pub async fn read_dropped_file(path: PathBuf) -> Result<Response, DropError> {
    off_the_runtime(move || read_now(&path)).await
}

/// Copies a dropped file to `machine` and gives back its path there.
#[tauri::command]
pub async fn copy_to_machine(machine: String, path: PathBuf) -> Result<String, DropError> {
    off_the_runtime(move || copy_now(&machine, &path)).await
}

/// Reads and ssh calls can take minutes; on the async workers they would hold up every other
/// command, agentd's requests among them.
async fn off_the_runtime<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, DropError> + Send + 'static,
) -> Result<T, DropError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| DropError::Interrupted(err.to_string()))?
}

fn read_now(path: &Path) -> Result<Response, DropError> {
    let read_error = |err| DropError::Read(path.to_path_buf(), err);
    let size = fs::metadata(path).map_err(read_error)?.len();
    if size > MAX_READ_BYTES {
        return Err(DropError::TooLarge(path.to_path_buf()));
    }
    Ok(Response::new(fs::read(path).map_err(read_error)?))
}

fn copy_now(machine: &str, path: &Path) -> Result<String, DropError> {
    if path.is_dir() {
        return Err(DropError::Folder(path.to_path_buf()));
    }
    let fail = |detail: String| DropError::Copy(path.to_path_buf(), machine.to_string(), detail);
    let entry = machines::resolve(machine)?;
    let os = entry.system();
    let folder = format!("{DROP_FOLDER}/{}", drop_id());
    let full_folder = make_folder(&entry, os, &folder).map_err(fail)?;
    let name = path
        .file_name()
        .map(|name| safe_name(&name.to_string_lossy()))
        .unwrap_or_default();
    let target = format!("{folder}/{name}");
    let copied = ask_within(scp(&entry, path, &target), "", "", COPY_TIMEOUT)
        .map_err(|err| fail(err.to_string()))?;
    if copied.code != Some(0) || copied.is_timed_out {
        return Err(fail(copied.stderr.trim().to_string()));
    }
    Ok(remote_path(os, &full_folder, &name))
}

/// Makes the folder below the home and gives back its full path, which scp cannot tell. On
/// Windows in two single `cmd` steps: a PowerShell login shell would take `&&` for itself.
fn make_folder(entry: &MachineEntry, os: MachineOs, folder: &str) -> Result<String, String> {
    if !os.is_windows() {
        return marked_path(&run(entry, &unix_folder_command(folder))?);
    }
    let windows = folder.replace('/', r"\");
    run(entry, &format!("cmd /d /c mkdir {windows}"))?;
    let home = marked_path(&run(entry, WINDOWS_HOME_COMMAND)?)?;
    Ok(format!(r"{home}\{windows}"))
}

/// What a command printed, or why it failed.
fn run(entry: &MachineEntry, command: &str) -> Result<String, String> {
    let asked = ask(ssh(entry, false, command), "", "").map_err(|err| err.to_string())?;
    if asked.code != Some(0) {
        return Err(asked.stderr.trim().to_string());
    }
    Ok(asked.stdout)
}

/// The path printed between the two markers, whatever came before or after them.
fn marked_path(stdout: &str) -> Result<String, String> {
    let path = stdout
        .split_once(PATH_MARKER)
        .and_then(|(_, rest)| rest.split_once(PATH_MARKER))
        .map(|(path, _)| path.trim())
        .filter(|path| !path.is_empty());
    path.map(str::to_string)
        .ok_or_else(|| format!("no folder path in the answer: {}", stdout.trim()))
}

fn unix_folder_command(folder: &str) -> String {
    format!(
        r#"sh -c 'mkdir -p "$HOME/{folder}" && printf "%s\n%s\n%s\n" {PATH_MARKER} "$HOME/{folder}" {PATH_MARKER}'"#
    )
}

/// The name the copy gets: scp before OpenSSH 9 splits the target at spaces and runs `;` or
/// `$(…)` on the other side.
fn safe_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || SAFE_NAME_PUNCTUATION.contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn remote_path(os: MachineOs, folder: &str, name: &str) -> String {
    let separator = if os.is_windows() { '\\' } else { '/' };
    format!("{folder}{separator}{name}")
}

fn scp(entry: &MachineEntry, file: &Path, target: &str) -> Command {
    let mut command = Command::new(connections::openssh_program("scp"));
    command.args([
        "-o",
        "BatchMode=yes",
        "-o",
        connections::SSH_CONNECT_TIMEOUT,
    ]);
    command
        .args(entry.port_args("-P"))
        .arg(file)
        .arg(format!("{}:{target}", entry.destination()));
    command
}

fn drop_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_nanos());
    format!("{nanos:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unix_makes_the_folder_below_home_and_names_it_in_full() {
        assert_eq!(
            unix_folder_command(".nexron-chat/dropped/1a"),
            r#"sh -c 'mkdir -p "$HOME/.nexron-chat/dropped/1a" && printf "%s\n%s\n%s\n" __bull_drop_folder__ "$HOME/.nexron-chat/dropped/1a" __bull_drop_folder__'"#
        );
    }

    #[test]
    fn the_folder_is_what_stands_between_the_markers_not_what_a_profile_printed_first() {
        let unix = "(base)\nWelcome back, jo\n__bull_drop_folder__\n/home/jo/.nexron-chat/dropped/1a\n__bull_drop_folder__\n";
        assert_eq!(
            marked_path(unix).as_deref(),
            Ok("/home/jo/.nexron-chat/dropped/1a")
        );
        let windows = "Loading personal profile...\r\n__bull_drop_folder__C:\\Users\\jo__bull_drop_folder__\r\n";
        assert_eq!(marked_path(windows).as_deref(), Ok(r"C:\Users\jo"));
        assert!(marked_path("(base)\n/home/jo\n").is_err());
    }

    #[test]
    fn windows_prints_the_home_between_the_markers() {
        assert_eq!(
            WINDOWS_HOME_COMMAND,
            "cmd /d /c echo __bull_drop_folder__%USERPROFILE%__bull_drop_folder__"
        );
    }

    #[test]
    fn a_name_keeps_letters_digits_and_dots_and_loses_what_a_shell_reads() {
        assert_eq!(
            safe_name("Bericht März 2026;rm $(x).pdf"),
            "Bericht_März_2026_rm___x_.pdf"
        );
    }

    #[test]
    fn the_copy_is_named_with_the_machines_separator() {
        assert_eq!(
            remote_path(
                MachineOs::Windows,
                r"C:\Users\jo\.nexron-chat\dropped\1a",
                "a.pdf"
            ),
            r"C:\Users\jo\.nexron-chat\dropped\1a\a.pdf"
        );
        assert_eq!(
            remote_path(
                MachineOs::Macos,
                "/Users/jo/.nexron-chat/dropped/1a",
                "a.pdf"
            ),
            "/Users/jo/.nexron-chat/dropped/1a/a.pdf"
        );
    }
}
