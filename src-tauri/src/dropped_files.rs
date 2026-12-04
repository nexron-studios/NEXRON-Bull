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
}

impl serde::Serialize for DropError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// The bytes of a dropped image, for the composer to attach.
#[tauri::command]
pub async fn read_dropped_file(path: PathBuf) -> Result<Response, DropError> {
    let size = fs::metadata(&path)
        .map_err(|err| DropError::Read(path.clone(), err))?
        .len();
    if size > MAX_READ_BYTES {
        return Err(DropError::TooLarge(path));
    }
    let bytes = fs::read(&path).map_err(|err| DropError::Read(path.clone(), err))?;
    Ok(Response::new(bytes))
}

/// Copies a dropped file to `machine` and gives back its path there.
#[tauri::command]
pub async fn copy_to_machine(machine: String, path: PathBuf) -> Result<String, DropError> {
    if path.is_dir() {
        return Err(DropError::Folder(path));
    }
    let entry = machines::resolve(&machine)?;
    let os = entry.system();
    let folder = format!("{DROP_FOLDER}/{}", drop_id());
    let fail = |detail: String| DropError::Copy(path.clone(), machine.clone(), detail);

    let made = ask(ssh(&entry, false, &folder_command(os, &folder)), "", "")
        .map_err(|err| fail(err.to_string()))?;
    let home_folder = made
        .stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty());
    let Some(home_folder) = home_folder.filter(|_| made.code == Some(0)) else {
        return Err(fail(made.stderr.trim().to_string()));
    };
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let copied = ask_within(
        scp(&entry, &path, &format!("{folder}/{name}")),
        "",
        "",
        COPY_TIMEOUT,
    )
    .map_err(|err| fail(err.to_string()))?;
    if copied.code != Some(0) || copied.is_timed_out {
        return Err(fail(copied.stderr.trim().to_string()));
    }
    Ok(remote_path(os, home_folder, &name))
}

/// Makes the folder and prints its full path, which scp cannot tell.
fn folder_command(os: MachineOs, folder: &str) -> String {
    if os.is_windows() {
        let windows = folder.replace('/', "\\");
        return format!("cmd /d /c mkdir {windows} && echo %USERPROFILE%\\{windows}");
    }
    format!("sh -c 'mkdir -p \"$HOME/{folder}\" && printf \"%s\\n\" \"$HOME/{folder}\"'")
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
    fn windows_makes_the_folder_with_cmd_and_names_it_in_full() {
        assert_eq!(
            folder_command(MachineOs::Windows, ".nexron-chat/dropped/1a"),
            r"cmd /d /c mkdir .nexron-chat\dropped\1a && echo %USERPROFILE%\.nexron-chat\dropped\1a"
        );
    }

    #[test]
    fn unix_makes_the_folder_below_home_and_names_it_in_full() {
        assert_eq!(
            folder_command(MachineOs::Linux, ".nexron-chat/dropped/1a"),
            r#"sh -c 'mkdir -p "$HOME/.nexron-chat/dropped/1a" && printf "%s\n" "$HOME/.nexron-chat/dropped/1a"'"#
        );
    }

    #[test]
    fn the_copy_is_named_with_the_machines_separator() {
        assert_eq!(
            remote_path(
                MachineOs::Windows,
                r"C:\Users\jo\.nexron-chat\dropped\1a",
                "a b.pdf"
            ),
            r"C:\Users\jo\.nexron-chat\dropped\1a\a b.pdf"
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
