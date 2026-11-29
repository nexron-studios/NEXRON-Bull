//! Logins Claude refused ("this login reached its time limit", 28.11.2026). Such a profile is no
//! place to move a chat to until someone logs in again, and the user hears of it once.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

/// How long a refusal counts when no file tells of a new login: macOS keeps it in the Keychain.
const MEMORY: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub struct LoginFailures(Mutex<HashMap<PathBuf, Failure>>);

struct Failure {
    credentials_changed: Option<SystemTime>,
    at: Instant,
}

impl LoginFailures {
    /// True the first time, so the user hears of a dead login once, not with every retry.
    pub fn note(&self, profile: &Path) -> bool {
        let is_new = !self.has(profile);
        self.failures().insert(profile.to_path_buf(), Failure { credentials_changed: credentials_changed(profile), at: Instant::now() });
        is_new
    }

    /// Refused lately and not logged in again since.
    pub fn has(&self, profile: &Path) -> bool {
        self.failures()
            .get(profile)
            .is_some_and(|failure| failure.credentials_changed == credentials_changed(profile) && failure.at.elapsed() < MEMORY)
    }

    /// A turn went through on the profile, so its login works again.
    pub fn forget(&self, profile: &Path) {
        self.failures().remove(profile);
    }

    fn failures(&self) -> MutexGuard<'_, HashMap<PathBuf, Failure>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// When the profile's login was last written; a new login rewrites it.
fn credentials_changed(profile: &Path) -> Option<SystemTime> {
    std::fs::metadata(profile.join(".credentials.json")).and_then(|meta| meta.modified()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_a_refused_login_once_until_a_new_login_or_a_turn() {
        let profile = std::env::temp_dir().join(format!("agentd-login-{}", std::process::id()));
        std::fs::create_dir_all(&profile).unwrap();
        let failures = LoginFailures::default();
        assert_eq!((failures.note(&profile), failures.note(&profile), failures.has(&profile)), (true, false, true));
        failures.forget(&profile);
        assert!(!failures.has(&profile));
        failures.note(&profile);
        std::fs::write(profile.join(".credentials.json"), "{}").unwrap();
        assert!(!failures.has(&profile), "a new login counts as fixed");
    }
}
