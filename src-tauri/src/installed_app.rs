//! Whether the installed Bull runs beside this one. Every window shows this machine's chats, so a
//! build run from `target/` (`npm run app:dev`) told of the same finished chat as the installed
//! app, its toast under PowerShell's name (notification_setting.rs). While the installed app runs,
//! the build keeps quiet in the background (Jonas, 28.11.2026). Windows only: there the toast
//! doubled; elsewhere the answer is always no and a build notifies as before.

use std::ffi::OsStr;
use std::path::Path;

/// A build run from Cargo's output folder, not an installed copy.
pub fn is_build_dir(exe_dir: &Path) -> bool {
    exe_dir.ends_with("target/debug") || exe_dir.ends_with("target/release")
}

/// Whether this process is a build from `target/` (`npm run app:dev`) rather than an installed
/// copy. A path that cannot be read counts as installed.
pub fn runs_from_build_dir() -> bool {
    tauri::utils::platform::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(is_build_dir))
        .unwrap_or(false)
}

/// An installed copy of this app: the same exe name, outside any build folder.
fn is_installed_copy(path: &Path, exe_name: &OsStr) -> bool {
    let is_same_name = path
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(exe_name));
    is_same_name && path.parent().is_some_and(|dir| !is_build_dir(dir))
}

/// True only for a build from `target/` while an installed copy runs. Asked before each
/// notification; any failure to look counts as no installed copy, so nothing goes missing.
#[tauri::command]
pub async fn is_installed_app_running() -> bool {
    let Ok(exe) = tauri::utils::platform::current_exe() else {
        return false;
    };
    let (Some(exe_dir), Some(exe_name)) = (exe.parent(), exe.file_name()) else {
        return false;
    };
    if !is_build_dir(exe_dir) {
        return false;
    }
    imp::running_exe_paths(exe_name)
        .iter()
        .any(|path| is_installed_copy(path, exe_name))
}

#[cfg(windows)]
mod imp {
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;

    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
        QueryFullProcessImageNameW,
    };
    use windows::core::PWSTR;

    /// The longest path Windows hands out, in UTF-16 units.
    const MAX_PATH_UNITS: usize = 32_768;

    /// The full paths of the running processes whose exe has this file name.
    pub fn running_exe_paths(exe_name: &OsStr) -> Vec<PathBuf> {
        // SAFETY: a plain snapshot call; the handle is closed before returning.
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return Vec::new();
        };
        let paths = named_paths(snapshot, exe_name);
        close(snapshot);
        paths
    }

    fn named_paths(snapshot: HANDLE, exe_name: &OsStr) -> Vec<PathBuf> {
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut paths = Vec::new();
        // SAFETY: `entry` carries its own size, as both calls require.
        let mut has_entry = unsafe { Process32FirstW(snapshot, &mut entry) }.is_ok();
        while has_entry {
            if name_of(&entry.szExeFile).eq_ignore_ascii_case(exe_name) {
                paths.extend(path_of(entry.th32ProcessID));
            }
            // SAFETY: as above.
            has_entry = unsafe { Process32NextW(snapshot, &mut entry) }.is_ok();
        }
        paths
    }

    fn name_of(raw: &[u16]) -> OsString {
        let len = raw.iter().position(|&unit| unit == 0).unwrap_or(raw.len());
        OsString::from_wide(&raw[..len])
    }

    /// None for a process this user may not look into; another user's Bull is not ours anyway.
    fn path_of(process_id: u32) -> Option<PathBuf> {
        // SAFETY: the handle is closed below whatever the query returns.
        let process =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id) }.ok()?;
        let mut buffer = vec![0u16; MAX_PATH_UNITS];
        let mut len = buffer.len() as u32;
        // SAFETY: `len` holds the buffer's size in UTF-16 units, as the call requires.
        let queried = unsafe {
            QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut len,
            )
        };
        close(process);
        queried.ok()?;
        Some(PathBuf::from(OsString::from_wide(&buffer[..len as usize])))
    }

    fn close(handle: HANDLE) {
        // SAFETY: each handle is closed exactly once. A failed close only leaks the handle, which
        // the next call does not depend on; nothing to recover.
        if let Err(error) = unsafe { CloseHandle(handle) } {
            eprintln!("installed_app.close_failed: {error}");
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::ffi::OsStr;
    use std::path::PathBuf;

    pub fn running_exe_paths(_exe_name: &OsStr) -> Vec<PathBuf> {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = "nexron-chat.exe";

    #[test]
    fn only_cargo_output_counts_as_a_build() {
        assert!(is_build_dir(Path::new(
            "nexron-bull/src-tauri/target/debug"
        )));
        assert!(!is_build_dir(Path::new(
            "/Applications/Bull.app/Contents/MacOS"
        )));
    }

    // Backslash paths only split into components on Windows.
    #[cfg(windows)]
    #[test]
    fn installed_app_counts_as_a_copy() {
        let path = Path::new(r"C:\Users\me\AppData\Local\NEXRON-Bull\nexron-chat.exe");
        assert!(is_installed_copy(path, OsStr::new(EXE)));
    }

    #[cfg(windows)]
    #[test]
    fn another_build_does_not_count() {
        let path = Path::new(r"C:\dev\nexron-bull\src-tauri\target\debug\nexron-chat.exe");
        assert!(!is_installed_copy(path, OsStr::new(EXE)));
    }

    #[cfg(windows)]
    #[test]
    fn another_program_does_not_count() {
        let path = Path::new(r"C:\Users\me\AppData\Local\NEXRON-Bull\agentd.exe");
        assert!(!is_installed_copy(path, OsStr::new(EXE)));
    }
}
