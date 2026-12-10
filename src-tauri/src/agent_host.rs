//! The commands the window reaches agentd through, on this machine and on SSH machines alike.

use tauri::{AppHandle, Manager};

use crate::connections::{ConnectionError, Connections, Machine};

/// Window event carrying one agentd event as a JSON string.
pub const AGENTD_EVENT: &str = "agentd";

#[derive(Debug, thiserror::Error)]
pub enum HostError {
    #[error(transparent)]
    Connection(#[from] ConnectionError),
    #[error("the request was cut off: {0}")]
    Interrupted(String),
}

impl serde::Serialize for HostError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// One protocol line for this machine (`machine` empty) or an SSH machine; the answer
/// arrives as an `agentd` event. Returns the id of the connection it went out on, which its
/// `disconnected` event names.
#[tauri::command]
pub async fn agentd_request(
    line: String,
    machine: Machine,
    app: AppHandle,
) -> Result<u64, HostError> {
    // Connecting and writing block, a prompt with images over a slow link for many seconds; on
    // the async workers that would hold up every other command.
    Ok(tauri::async_runtime::spawn_blocking(move || {
        app.state::<Connections>().send(&machine, line)
    })
    .await
    .map_err(|err| HostError::Interrupted(err.to_string()))??)
}
