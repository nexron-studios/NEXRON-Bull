//! One `agentd connect` per machine, JSON lines both ways: for this machine a local child
//! process, for another one over `ssh -T`. Either way Claude runs under a background
//! `agentd serve` and outlives the app. Events go to one window event; tab ids and request ids
//! are unique app-wide, so the frontend needs no machine on events. The line ssh runs there
//! depends on the machine's system (`machine_os`).

use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::agent_host::AGENTD_EVENT;
use crate::local_agentd;
use crate::machine_setup;
use crate::machines::{self, MachineEntry, MachineStore};

/// How long ssh tries to reach a host. Without it Windows gives up on an unreachable one after
/// ~21 s (measured against `nexron-server` offline), and every view asking it waits that long;
/// 10 s still leaves a slow Tailscale relay path plenty of room. On the command line it wins over
/// a `ConnectTimeout` in `~/.ssh/config`.
pub(crate) const SSH_CONNECT_TIMEOUT: &str = "ConnectTimeout=10";
/// Longer than a swap of this machine's server takes, short enough not to hold a request long.
const LOCAL_RESTART_WAIT: Duration = Duration::from_secs(5);
const LOCAL_RESTART_POLL: Duration = Duration::from_millis(50);

/// An SSH host alias; `None` is this machine.
pub type Machine = Option<String>;

#[derive(Debug, thiserror::Error)]
pub enum ConnectionError {
    #[error("cannot start agentd connect for {name}: {1}", name = name_of(.0))]
    Spawn(Machine, io::Error),
    #[error("connection to {} is closed", name_of(.0))]
    Closed(Machine),
    #[error(transparent)]
    Local(#[from] local_agentd::LocalAgentdError),
    #[error(transparent)]
    Machine(#[from] machines::MachinesError),
    #[error("agentd is being replaced on {}", name_of(.0))]
    Installing(Machine),
}

fn name_of(machine: &Machine) -> &str {
    machine.as_deref().unwrap_or("this machine")
}

/// A line for agentd and where its writer answers whether it went out.
type Outgoing = (String, Sender<bool>);

struct Connection {
    /// Tells a pump whose connection ended from the one that replaced it.
    id: u64,
    /// To the connection's writer thread: a long write (a prompt with images over a slow link)
    /// holds up only the lines after it on this machine.
    lines: Sender<Outgoing>,
    writer: JoinHandle<()>,
    /// Kills the process and waits for it; an already ended one is just as good.
    end_process: Box<dyn FnOnce() + Send>,
}

type Slot = Arc<Mutex<Option<Connection>>>;

/// Each machine's connection behind a lock of its own, so connecting to or writing to one
/// machine never waits for another. Whoever takes a connection out ends it.
#[derive(Default)]
struct Slots {
    /// Held only to find a machine's slot.
    slots: Mutex<HashMap<Machine, Slot>>,
    /// Machines agentd is being installed on; nothing connects there meanwhile.
    installing: Arc<Mutex<HashSet<Machine>>>,
}

impl Slots {
    fn slot(&self, machine: &Machine) -> Slot {
        Arc::clone(lock(&self.slots).entry(machine.clone()).or_default())
    }

    /// Sends one line after the machine's earlier ones, connecting first if needed, and returns
    /// the connection's id once the line went out.
    fn send(
        &self,
        machine: &Machine,
        line: String,
        connect: impl FnOnce() -> Result<Connection, ConnectionError>,
    ) -> Result<u64, ConnectionError> {
        let slot = self.slot(machine);
        let mut current = lock(&slot);
        if lock(&self.installing).contains(machine) {
            return Err(ConnectionError::Installing(machine.clone()));
        }
        let connection = match current.take() {
            Some(connection) => connection,
            None => connect()?,
        };
        let (answer, is_written) = mpsc::channel();
        if connection.lines.send((line, answer)).is_err() {
            drop(current);
            end(Some(connection));
            return Err(ConnectionError::Closed(machine.clone()));
        }
        let id = connection.id;
        *current = Some(connection);
        drop(current);
        // A writer that stopped at an earlier line drops this one unanswered.
        if is_written.recv().unwrap_or(false) {
            return Ok(id);
        }
        end(self.take_if(machine, id));
        Err(ConnectionError::Closed(machine.clone()))
    }

    fn take(&self, machine: &Machine) -> Option<Connection> {
        lock(&self.slot(machine)).take()
    }

    /// Takes the machine's connection only while it is still the one with this id.
    fn take_if(&self, machine: &Machine, id: u64) -> Option<Connection> {
        lock(&self.slot(machine)).take_if(|connection| connection.id == id)
    }

    fn pause(&self, machine: &Machine) -> Paused {
        let connection = {
            // Under the machine's lock, the one `send` holds while it checks and connects: no
            // connection can open between marking the machine and closing what it has.
            let slot = self.slot(machine);
            let mut current = lock(&slot);
            lock(&self.installing).insert(machine.clone());
            current.take()
        };
        // A line already on its way goes out whole: the window sent it before the pause, and a
        // prompt cut off half-way would fail.
        end_after_writes(connection);
        Paused {
            installing: Arc::clone(&self.installing),
            machine: machine.clone(),
        }
    }
}

pub struct Connections {
    app: AppHandle,
    slots: Arc<Slots>,
    next_id: AtomicU64,
    /// Machines of unknown system already asked for it this run, see `learn_system`.
    systems_asked: Arc<Mutex<HashSet<String>>>,
}

/// Lets the machine connect again once dropped.
pub struct Paused {
    installing: Arc<Mutex<HashSet<Machine>>>,
    machine: Machine,
}

impl Drop for Paused {
    fn drop(&mut self) {
        lock(&self.installing).remove(&self.machine);
    }
}

impl Connections {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            slots: Arc::new(Slots::default()),
            next_id: AtomicU64::new(0),
            systems_asked: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// Closes the machine's connection and refuses new ones until the guard is dropped: its
    /// `agentd connect` would lock the exe being replaced.
    pub fn pause(&self, machine: &Machine) -> Paused {
        self.slots.pause(machine)
    }

    /// Ends the connection to a machine; its pump tells the window, as for any lost connection.
    pub fn disconnect(&self, name: &str) {
        end(self.slots.take(&Some(name.to_string())));
    }

    /// Sends one protocol line, connecting first if needed, and returns the connection's id.
    /// Blocks until the line is written, so it belongs off the async runtime.
    pub fn send(&self, machine: &Machine, line: String) -> Result<u64, ConnectionError> {
        if machine.is_none() {
            self.wait_out_local_restart();
        }
        self.slots.send(machine, line, || self.connect(machine))
    }

    /// This machine's server is swapped in under a second (`local_restart`); a request meanwhile
    /// waits for the new one instead of failing.
    fn wait_out_local_restart(&self) {
        let deadline = Instant::now() + LOCAL_RESTART_WAIT;
        while lock(&self.slots.installing).contains(&None) && Instant::now() < deadline {
            thread::sleep(LOCAL_RESTART_POLL);
        }
    }

    fn connect(&self, machine: &Machine) -> Result<Connection, ConnectionError> {
        let mut command = match machine {
            Some(name) => ssh_command(&machines::resolve(name)?),
            None => local_command()?,
        };
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        hide_console(&mut command);
        let mut child = command
            .spawn()
            .map_err(|err| ConnectionError::Spawn(machine.clone(), err))?;
        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ConnectionError::Closed(machine.clone()));
        };
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        if let Some(stdout) = child.stdout.take() {
            let (app, slots, machine) =
                (self.app.clone(), Arc::clone(&self.slots), machine.clone());
            let systems_asked = Arc::clone(&self.systems_asked);
            thread::spawn(move || {
                pump(&app, &slots, &machine, id, stdout, || {
                    learn_system(&app, &systems_asked, &machine)
                });
            });
        }
        let (lines, writer) = spawn_writer(stdin);
        Ok(Connection {
            id,
            lines,
            writer,
            end_process: Box::new(move || {
                // Already ended is just as good.
                let _ = child.kill();
                let _ = child.wait();
            }),
        })
    }
}

/// Writes the connection's lines in order until one fails; what was queued behind that one
/// goes unanswered, which its sender takes as closed.
fn spawn_writer(mut stdin: impl Write + Send + 'static) -> (Sender<Outgoing>, JoinHandle<()>) {
    let (lines, queued) = mpsc::channel::<Outgoing>();
    let writer = thread::spawn(move || {
        for (line, answer) in queued {
            let is_written = writeln!(stdin, "{line}")
                .and_then(|()| stdin.flush())
                .is_ok();
            // A sender that is gone needs no answer.
            let _ = answer.send(is_written);
            if !is_written {
                return;
            }
        }
    });
    (lines, writer)
}

fn ssh_command(entry: &MachineEntry) -> Command {
    let mut command = Command::new(ssh_program());
    // stderr stays unread: when the connection fails, the setup assistant's check tells why.
    command
        .args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            SSH_CONNECT_TIMEOUT,
            "-o",
            "ServerAliveInterval=15",
        ])
        .args(entry.ssh_args())
        .arg(entry.system().connect_command())
        .stderr(Stdio::null());
    command
}

fn local_command() -> Result<Command, ConnectionError> {
    let mut command = Command::new(local_agentd::installed_exe()?);
    // agentd's own complaints (no server, refused token) land in the app's log.
    command.arg("connect").stderr(Stdio::inherit());
    Ok(command)
}

/// Forwards agentd's lines until the connection ends, then tells the window so the tabs of
/// that machine stop waiting.
/// `before_telling` runs once the connection is gone, before the window hears of it and connects again.
fn pump(
    app: &AppHandle,
    slots: &Slots,
    machine: &Machine,
    id: u64,
    stdout: impl io::Read,
    before_telling: impl FnOnce(),
) {
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        // A closed window has nobody left to tell.
        let _ = app.emit(AGENTD_EVENT, line);
    }
    end(slots.take_if(machine, id));
    before_telling();
    // The id tells the window which requests died with this connection: one sent meanwhile may
    // already be on its replacement.
    let lost = serde_json::json!({ "type": "disconnected", "machine": machine, "connection": id })
        .to_string();
    let _ = app.emit(AGENTD_EVENT, lost);
}

/// A machine listed while `uname` did not get through has no system yet and is spoken to as
/// Windows. When such a connection ends, `uname` is asked once per run, so the next connection
/// speaks the machine's own shell. An offline machine learns it at its next check instead.
fn learn_system(app: &AppHandle, systems_asked: &Mutex<HashSet<String>>, machine: &Machine) {
    let Some(entry) = machine
        .as_deref()
        .and_then(|name| machines::resolve(name).ok())
    else {
        return;
    };
    if !should_ask_system(&entry, &mut lock(systems_asked)) {
        return;
    }
    if let Ok(platform) = machine_setup::platform(&entry, false) {
        app.state::<MachineStore>().remember_os(&entry, platform.os);
    }
}

fn should_ask_system(entry: &MachineEntry, asked: &mut HashSet<String>) -> bool {
    entry.os.is_none() && asked.insert(entry.name.clone())
}

fn end(connection: Option<Connection>) {
    if let Some(connection) = connection {
        (connection.end_process)();
    }
}

/// Lets the lines already queued go out, then ends the process.
fn end_after_writes(connection: Option<Connection>) {
    if let Some(connection) = connection {
        drop(connection.lines);
        // A writer that panicked has written all it will.
        let _ = connection.writer.join();
        (connection.end_process)();
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panicked reader thread leaves the map usable.
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn ssh_program() -> PathBuf {
    openssh_program("ssh")
}

/// Windows' own OpenSSH: Git's ssh.exe, often first on PATH, mangles the remote cmd line.
pub(crate) fn openssh_program(name: &str) -> PathBuf {
    match std::env::var_os("SystemRoot") {
        Some(root) if cfg!(windows) => PathBuf::from(root)
            .join("System32")
            .join("OpenSSH")
            .join(format!("{name}.exe")),
        _ => PathBuf::from(name),
    }
}

#[cfg(windows)]
pub(crate) fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub(crate) fn hide_console(_command: &mut Command) {}

pub(crate) fn home_folder() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine_os::MachineOs;

    fn entry(name: &str, os: Option<MachineOs>) -> MachineEntry {
        MachineEntry {
            name: name.into(),
            host: name.into(),
            user: None,
            port: None,
            os,
        }
    }

    #[test]
    fn asks_a_machine_of_unknown_system_once_per_run() {
        let mut asked = HashSet::new();
        assert!(should_ask_system(&entry("box", None), &mut asked));
        assert!(!should_ask_system(&entry("box", None), &mut asked));
        assert!(!should_ask_system(
            &entry("mac", Some(MachineOs::Macos)),
            &mut asked
        ));
        assert_eq!(asked, HashSet::from(["box".to_string()]));
    }

    const WAIT: Duration = Duration::from_secs(5);

    /// Says when a write started, then blocks until released, like a pipe to a slow machine.
    struct StuckWriter {
        started: Sender<()>,
        release: mpsc::Receiver<()>,
    }

    impl Write for StuckWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let _ = self.started.send(());
            let _ = self.release.recv();
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[derive(Clone, Default)]
    struct SharedWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for SharedWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            lock(&self.0).extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct BrokenPipe;

    impl Write for BrokenPipe {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::ErrorKind::BrokenPipe.into())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn connection(
        id: u64,
        writer: impl Write + Send + 'static,
        end_process: impl FnOnce() + Send + 'static,
    ) -> Connection {
        let (lines, writer) = spawn_writer(writer);
        Connection {
            id,
            lines,
            writer,
            end_process: Box::new(end_process),
        }
    }

    #[test]
    fn a_stuck_write_to_one_machine_does_not_hold_up_another() {
        let slots = Arc::new(Slots::default());
        let (started, has_started) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let stuck = {
            let slots = Arc::clone(&slots);
            thread::spawn(move || {
                let writer = StuckWriter {
                    started,
                    release: released,
                };
                slots.send(&Some("a".into()), "big".into(), || {
                    Ok(connection(1, writer, || {}))
                })
            })
        };
        has_started
            .recv_timeout(WAIT)
            .expect("the write to a started");

        let written = SharedWriter::default();
        let (sent, is_sent) = mpsc::channel();
        {
            let (slots, written) = (Arc::clone(&slots), written.clone());
            thread::spawn(move || {
                let _ = sent.send(slots.send(&Some("b".into()), "small".into(), || {
                    Ok(connection(2, written, || {}))
                }));
            });
        }
        let id = is_sent
            .recv_timeout(WAIT)
            .expect("b waited for a")
            .expect("b took the line");

        assert_eq!(id, 2);
        assert_eq!(*lock(&written.0), b"small\n");
        release.send(()).unwrap();
        release.send(()).unwrap();
        assert_eq!(stuck.join().unwrap().unwrap(), 1);
    }

    #[test]
    fn a_failed_write_ends_the_process_and_the_next_line_connects_again() {
        let slots = Slots::default();
        let machine = Some("box".to_string());
        let (ended, has_ended) = mpsc::channel();
        let sent = slots.send(&machine, "lost".into(), || {
            Ok(connection(1, BrokenPipe, move || ended.send(()).unwrap()))
        });

        assert!(matches!(sent, Err(ConnectionError::Closed(_))));
        has_ended.recv_timeout(WAIT).expect("the process was ended");
        let again = slots.send(&machine, "next".into(), || {
            Ok(connection(2, SharedWriter::default(), || {}))
        });
        assert_eq!(again.unwrap(), 2);
    }

    #[test]
    fn a_pause_lets_a_line_on_its_way_finish_before_it_ends_the_process() {
        let slots = Arc::new(Slots::default());
        let machine = Some("box".to_string());
        let (started, has_started) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let (ended, has_ended) = mpsc::channel();
        let sending = {
            let (slots, machine) = (Arc::clone(&slots), machine.clone());
            thread::spawn(move || {
                let writer = StuckWriter {
                    started,
                    release: released,
                };
                slots.send(&machine, "prompt".into(), || {
                    Ok(connection(1, writer, move || ended.send(()).unwrap()))
                })
            })
        };
        has_started.recv_timeout(WAIT).expect("the write started");
        let pausing = {
            let (slots, machine) = (Arc::clone(&slots), machine.clone());
            thread::spawn(move || drop(slots.pause(&machine)))
        };

        assert!(has_ended.recv_timeout(Duration::from_millis(200)).is_err());
        release.send(()).unwrap();
        release.send(()).unwrap();
        assert_eq!(sending.join().unwrap().unwrap(), 1);
        pausing.join().unwrap();
        has_ended.recv_timeout(WAIT).expect("the process was ended");
    }
}
