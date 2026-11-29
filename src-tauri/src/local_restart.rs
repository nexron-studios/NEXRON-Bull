//! Swaps this machine's agentd server for the one the app ships. An app update cannot replace a
//! running server, and the server never goes idle while an open chat keeps its Claude, so its
//! fixes stayed out until the user closed every chat. The window stops the Claude of its idle
//! chats instead (they resume on their next prompt) and calls this once nothing runs here.

use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::State;

use crate::connections::{self, Connections};
use crate::local_agentd;
use crate::remote_call::ask;

const RUNNING_LINE: &str = r#"{"op":"running","id":1}"#;
/// The server's port (`agentd/src/server.rs`); `AGENTD_PORT` moves it there and here alike.
const DEFAULT_PORT: u16 = 14620;
const PORT_VAR: &str = "AGENTD_PORT";
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
/// A killed server lets go of its port at once, and Windows of its exe a moment later; past this
/// something else holds them.
const RELEASE_TIMEOUT: Duration = Duration::from_secs(10);
const RETRY_DELAY: Duration = Duration::from_millis(200);

#[derive(Debug, thiserror::Error, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RestartError {
    #[error("{count} chats still run on this machine")]
    TabsRunning { count: usize },
    #[error("the agentd server does not say which chats run")]
    TabsUnknown,
    #[error("cannot stop the agentd server: {detail}")]
    StopFailed { detail: String },
    #[error("cannot install the new agentd: {detail}")]
    InstallFailed { detail: String },
}

/// Puts the app's agentd in place of the copy and stops the server running from the old one; the
/// next request starts the new server. Refuses while a chat runs, or when the server cannot say:
/// stopping it would end them.
#[tauri::command(async)]
pub fn restart_local_agentd(connections: State<'_, Connections>) -> Result<(), RestartError> {
    let installed = local_agentd::installed_path().map_err(|err| RestartError::InstallFailed {
        detail: err.to_string(),
    })?;
    if !is_server_up() {
        return replace(&installed);
    }
    // Looked up before the pause, so Bull's own requests wait only for the swap itself.
    let pid = listener_pid(server_address().port());
    // Bull's own requests wait meanwhile instead of starting a chat the stop would end.
    let _paused = connections.pause(&None);
    // shortcut: a chat another app (the phone bridge) starts between this answer and the stop ends
    // with the server; the window is a fraction of a second. A server op that refuses new chats and
    // exits once idle would close it, but the servers already out there do not know one.
    match running_tabs(&installed) {
        Some(0) => {}
        Some(count) => return Err(RestartError::TabsRunning { count }),
        None => return Err(RestartError::TabsUnknown),
    }
    // First the new exe, then the stop: a relay that starts a server once the old one is gone
    // (the phone bridge's) starts the new one.
    replace(&installed)?;
    stop_server(pid)
}

fn replace(installed: &Path) -> Result<(), RestartError> {
    local_agentd::replace_running(installed).map_err(|err| RestartError::InstallFailed {
        detail: err.to_string(),
    })
}

fn server_address() -> SocketAddr {
    let port = std::env::var(PORT_VAR)
        .ok()
        .and_then(|port| port.parse().ok())
        .unwrap_or(DEFAULT_PORT);
    SocketAddr::from((Ipv4Addr::LOCALHOST, port))
}

fn is_server_up() -> bool {
    TcpStream::connect_timeout(&server_address(), PROBE_TIMEOUT).is_ok()
}

/// The tabs the server runs Claude for; `None` when it gives no answer.
fn running_tabs(installed: &Path) -> Option<usize> {
    let mut connect = Command::new(installed);
    connect.arg("connect");
    ask(connect, RUNNING_LINE, "running")
        .ok()
        .and_then(|asked| asked.answer)
        .and_then(|answer| answer["tabs"].as_array().map(Vec::len))
}

/// Ends the process listening on the server's port, and only that one: relays see their
/// connection close and start the server again on demand.
fn stop_server(pid: Option<u32>) -> Result<(), RestartError> {
    let mut stop = match pid {
        Some(pid) => kill_command(pid),
        None => fallback_stop_command().ok_or_else(|| RestartError::StopFailed {
            detail: format!(
                "no process found listening on port {}",
                server_address().port()
            ),
        })?,
    };
    connections::hide_console(&mut stop);
    // Its exit code says little (the server may have exited by itself); the port tells.
    let status = stop.status().map_err(|err| RestartError::StopFailed {
        detail: err.to_string(),
    })?;
    retry(|| if is_server_up() { Err(()) } else { Ok(()) }).map_err(|()| RestartError::StopFailed {
        detail: format!("the server still listens after the stop ({status})"),
    })
}

/// Without `lsof` a Unix system cannot name the server's process: every agentd of this user ends,
/// as an install on another machine does it. Windows always can, through PowerShell.
#[cfg(not(windows))]
fn fallback_stop_command() -> Option<Command> {
    let mut command = Command::new("sh");
    command.args(["-c", r#"pkill -u "$(id -u)" -x agentd"#]);
    Some(command)
}

#[cfg(windows)]
fn fallback_stop_command() -> Option<Command> {
    None
}

/// The id of the process listening on `port` on this machine, `None` when the system cannot say.
fn listener_pid(port: u16) -> Option<u32> {
    let mut find = find_listener_command(port);
    connections::hide_console(&mut find);
    let output = find.output().ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| line.trim().parse().ok())
}

/// `Get-NetTCPConnection` rather than `netstat`, whose state column is in the system's language.
#[cfg(windows)]
fn find_listener_command(port: u16) -> Command {
    let mut command = Command::new("powershell");
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        &format!(
            "Get-NetTCPConnection -State Listen -LocalPort {port} -ErrorAction SilentlyContinue              | Select-Object -ExpandProperty OwningProcess"
        ),
    ]);
    command
}

#[cfg(not(windows))]
fn find_listener_command(port: u16) -> Command {
    let mut command = Command::new("lsof");
    command.args(["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"]);
    command
}

#[cfg(windows)]
fn kill_command(pid: u32) -> Command {
    let mut command = Command::new("taskkill");
    command.args(["/f", "/pid", &pid.to_string()]);
    command
}

#[cfg(not(windows))]
fn kill_command(pid: u32) -> Command {
    let mut command = Command::new("kill");
    command.arg(pid.to_string());
    command
}

/// `attempt` until it succeeds or `RELEASE_TIMEOUT` passed; the last result either way.
fn retry<T, E>(mut attempt: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    let deadline = Instant::now() + RELEASE_TIMEOUT;
    loop {
        match attempt() {
            Err(_) if Instant::now() < deadline => thread::sleep(RETRY_DELAY),
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_until_the_attempt_succeeds() {
        let mut attempts = 0;
        let result = retry(|| {
            attempts += 1;
            if attempts < 3 { Err(()) } else { Ok(attempts) }
        });
        assert_eq!(result, Ok(3));
    }

    /// Stands in for the server: a process of this test listening on a port of its own. Windows
    /// only: a Unix runner need not have `lsof`, and the restart falls back to `pkill` there.
    #[cfg(windows)]
    #[test]
    fn finds_the_process_listening_on_a_port() {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(listener_pid(port), Some(std::process::id()));
    }

    #[test]
    fn says_why_a_restart_was_refused() {
        let refusal = serde_json::to_value(RestartError::TabsRunning { count: 2 }).unwrap();
        assert_eq!(
            refusal,
            serde_json::json!({ "kind": "tabs_running", "count": 2 })
        );
    }
}
