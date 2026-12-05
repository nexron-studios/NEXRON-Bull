//! A path in Claude's answer, shown in the file manager: a folder opens, a file is selected in its
//! folder. A file is never opened with its program, so clicking a path can never run a script.

use std::path::PathBuf;

use crate::connections::home_folder;

/// `~/…` as the home folder; every other path as it is.
fn expanded(path: &str) -> PathBuf {
    match (path.strip_prefix("~/"), home_folder()) {
        (Some(rest), Some(home)) => home.join(rest),
        _ => PathBuf::from(path),
    }
}

// Async: a command runs on a worker then, so a slow or stale network path never blocks the window.
#[tauri::command]
pub async fn show_local_path(path: String) -> Result<(), tauri_plugin_opener::Error> {
    let path = expanded(&path);
    // On macOS an app bundle is a folder that `open` launches, so there every path is revealed.
    if path.is_dir() && !cfg!(target_os = "macos") {
        return tauri_plugin_opener::open_path(&path, None::<&str>);
    }
    tauri_plugin_opener::reveal_item_in_dir(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_the_home_folder_only_at_the_start() {
        let home = home_folder().expect("tests run with a home folder");
        assert_eq!(expanded("~/dev"), home.join("dev"));
        assert_eq!(expanded("C:\\me\\~/x"), PathBuf::from("C:\\me\\~/x"));
    }
}
