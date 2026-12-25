//! The Win32 calls behind staying awake, the countdown and the shutdown.

use std::io;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;

use super::COUNTDOWN_SECONDS;
use crate::protocol::ShutdownTexts;

/// Stands in for `shutdown.exe` in tests, which must never shut down the machine they run on.
const SHUTDOWN_VAR: &str = "AGENTD_SHUTDOWN";
const TITLE: &str = "Bull";

#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(flags: u32) -> u32;
    fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    fn WTSGetActiveConsoleSessionId() -> u32;
}

#[link(name = "wtsapi32")]
extern "system" {
    fn WTSSendMessageW(
        server: isize,
        session: u32,
        title: *const u16,
        title_bytes: u32,
        message: *const u16,
        message_bytes: u32,
        style: u32,
        timeout_seconds: u32,
        response: *mut u32,
        wait: i32,
    ) -> i32;
}

const ES_SYSTEM_REQUIRED: u32 = 0x1;
const ES_CONTINUOUS: u32 = 0x8000_0000;

/// Keeps the PC awake until dropped; the display may go dark. Windows ties it to the calling
/// thread and ends it with that thread, so only the power clock's thread holds and drops it.
pub(super) struct Awake;

impl Awake {
    pub(super) fn hold() -> io::Result<Self> {
        // SAFETY: takes flags only.
        if unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self)
    }

    pub(super) fn is_held(&mut self) -> bool {
        true
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        // SAFETY: takes flags only.
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}

/// The dialog before the shutdown, over every app.
pub(super) struct Countdown(Receiver<bool>);

impl Countdown {
    pub(super) fn show(texts: &ShutdownTexts) -> io::Result<Self> {
        // Windows names the buttons itself, so the text says what OK does.
        let message = format!("{}\n\nOK: {}", texts.message, texts.now);
        let (sender, answer) = mpsc::channel();
        thread::spawn(move || sender.send(ask(&message)));
        Ok(Self(answer))
    }

    /// Whether to shut down; `None` while the dialog is still up.
    pub(super) fn answer(&mut self) -> Option<bool> {
        match self.0.try_recv() {
            Ok(is_accepted) => Some(is_accepted),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => Some(false),
        }
    }

    /// Whether the user cancelled in the outdated dialog, which must still count.
    /// shortcut: Windows cannot take the dialog back, so this waits up to a minute for its end. A
    /// window of our own once that confuses anyone.
    pub(super) fn close(self) -> bool {
        self.0.recv() == Ok(false)
    }
}

/// Sent to the user's session instead of a plain message box: an agentd started over SSH runs in
/// session 0, whose windows nobody sees.
fn ask(message: &str) -> bool {
    const MB_OKCANCEL: u32 = 0x1;
    const MB_ICONWARNING: u32 = 0x30;
    /// Cancel: an Enter meant for another window must not shut down.
    const MB_DEFBUTTON2: u32 = 0x100;
    const MB_SETFOREGROUND: u32 = 0x1_0000;
    const MB_TOPMOST: u32 = 0x4_0000;
    const IDOK: u32 = 1;
    const IDTIMEOUT: u32 = 32_000;
    const NO_SESSION: u32 = u32::MAX;

    let session = user_session();
    // Would mean our own session, and a dialog nobody sees must not run out into a shutdown.
    if session == NO_SESSION {
        return false;
    }

    let (title, message) = (wide(TITLE), wide(message));
    let bytes = |text: &[u16]| u32::try_from(std::mem::size_of_val(text)).unwrap_or(0);
    let mut response = 0;
    // SAFETY: both texts outlive the call, which waits for the answer, and their sizes are in bytes.
    let is_shown = unsafe {
        WTSSendMessageW(
            0,
            session,
            title.as_ptr(),
            bytes(&title),
            message.as_ptr(),
            bytes(&message),
            MB_OKCANCEL | MB_ICONWARNING | MB_DEFBUTTON2 | MB_SETFOREGROUND | MB_TOPMOST,
            COUNTDOWN_SECONDS,
            &mut response,
            1,
        )
    } != 0;
    if !is_shown {
        eprintln!("agentd: could not show the countdown: {}", io::Error::last_os_error());
    }
    is_shown && matches!(response, IDOK | IDTIMEOUT)
}

/// Our own session, which may be a remote desktop; from session 0 the one at the screen.
fn user_session() -> u32 {
    let mut session = 0;
    // SAFETY: writes one u32 we own.
    unsafe {
        if ProcessIdToSessionId(std::process::id(), &mut session) != 0 && session != 0 {
            return session;
        }
        WTSGetActiveConsoleSessionId()
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Windows asks for no permission.
pub(super) fn is_shutdown_allowed() -> bool {
    true
}

pub(super) fn shut_down() -> bool {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let program = std::env::var_os(SHUTDOWN_VAR).map_or_else(system_shutdown, PathBuf::from);
    // `/t 0` without `/f`: apps may still ask about unsaved work. Any later time would force them.
    Command::new(program)
        .args(["/s", "/t", "0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .is_ok_and(|status| status.success())
}

fn system_shutdown() -> PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(root).join("System32").join("shutdown.exe")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_pc_awake_until_dropped() {
        // Each call returns the state before it.
        let set = |flags| unsafe { SetThreadExecutionState(flags) };

        let awake = Awake::hold().unwrap();
        assert_eq!(set(ES_CONTINUOUS | ES_SYSTEM_REQUIRED), ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        drop(awake);
        assert_eq!(set(ES_CONTINUOUS), ES_CONTINUOUS);
    }

    #[test]
    fn hears_a_cancel_in_an_outdated_dialog() {
        let closed_with = |is_accepted| {
            let (sender, answer) = mpsc::channel();
            sender.send(is_accepted).unwrap();
            Countdown(answer).close()
        };
        assert!(closed_with(false));
        assert!(!closed_with(true));
    }
}
