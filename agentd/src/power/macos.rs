//! `caffeinate` and System Events. Also built on Linux, where `IS_SUPPORTED` keeps it unused.

use std::io;
use std::process::{Child, Command, Stdio};

use super::COUNTDOWN_SECONDS;
use crate::protocol::ShutdownTexts;

/// Stands in for `osascript` in tests, which must never shut down the machine they run on.
const OSASCRIPT_VAR: &str = "AGENTD_OSASCRIPT";

/// Asks System Events for something harmless: macOS puts up its permission prompt now, while the
/// user is there, and not at the shutdown when nobody is.
const PROBE: &str = r#"tell application "System Events" to get running of screen saver preferences"#;
/// Like the Apple menu: apps may still ask about unsaved work, which then stops the shutdown.
const SHUT_DOWN: &str = r#"tell application "System Events" to shut down"#;
/// The texts come as arguments, never as part of the script. Cancel makes osascript exit with 1.
const COUNTDOWN: &str = r#"on run argv
    display dialog (item 1 of argv) with title "Bull" buttons {item 2 of argv, item 3 of argv} default button 2 cancel button 1 with icon caution giving up after (item 4 of argv as integer)
end run"#;

/// Keeps the Mac awake until dropped.
pub(super) struct Awake(Child);

impl Awake {
    pub(super) fn hold() -> io::Result<Self> {
        // Only the system stays awake, the display may go dark. `-w`: never outlives agentd.
        let pid = std::process::id().to_string();
        quiet(Command::new("/usr/bin/caffeinate").args(["-i", "-w", &pid])).spawn().map(Self)
    }

    /// One that ended by itself holds nothing any more.
    pub(super) fn is_held(&mut self) -> bool {
        matches!(self.0.try_wait(), Ok(None))
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The dialog before the shutdown, over every app.
pub(super) struct Countdown(Child);

impl Countdown {
    pub(super) fn show(texts: &ShutdownTexts) -> io::Result<Self> {
        let mut command = osascript(COUNTDOWN);
        command.args([&texts.message, &texts.cancel, &texts.now]).arg(COUNTDOWN_SECONDS.to_string());
        command.spawn().map(Self)
    }

    /// Whether to shut down; `None` while the dialog is still up.
    pub(super) fn answer(&mut self) -> Option<bool> {
        match self.0.try_wait() {
            Ok(Some(status)) => Some(status.success()),
            Ok(None) => None,
            Err(_) => Some(false),
        }
    }

    /// Takes the dialog back; whether the user still cancelled in it.
    pub(super) fn close(mut self) -> bool {
        let _ = self.0.kill();
        let _ = self.0.wait();
        false
    }
}

pub(super) fn is_shutdown_allowed() -> bool {
    super::IS_SUPPORTED && osascript(PROBE).status().is_ok_and(|status| status.success())
}

pub(super) fn shut_down() -> bool {
    osascript(SHUT_DOWN).status().is_ok_and(|status| status.success())
}

fn osascript(script: &str) -> Command {
    let program = std::env::var_os(OSASCRIPT_VAR).unwrap_or_else(|| "/usr/bin/osascript".into());
    let mut command = Command::new(program);
    quiet(command.args(["-e", script]));
    command
}

/// agentd's stdout carries the protocol; a child must not write into it.
fn quiet(command: &mut Command) -> &mut Command {
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
}
