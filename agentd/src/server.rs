//! agentd on another machine. `agentd serve` owns the Claude processes and listens on localhost;
//! `agentd connect`, started over SSH, relays one app to it. Claude keeps running when the SSH
//! connection ends, because only the server, not the relay, is its parent.

use std::collections::BTreeMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use crate::daemon::Daemon;
use crate::paths::{home, APP_FOLDER};

const DEFAULT_PORT: u16 = 14620;
/// Lets the tests run their own server next to a real one.
const PORT_VAR: &str = "AGENTD_PORT";
const HANDSHAKE_OK: &[u8; 3] = b"ok\n";
const START_TIMEOUT: Duration = Duration::from_secs(15);
const RETRY_DELAY: Duration = Duration::from_millis(200);
const IDLE_CHECK: Duration = Duration::from_secs(30);
/// Requests still waiting for their answer, over all apps. An app puts an id only on what answers,
/// but an op that never does would keep its entry; past this the oldest are given up.
const MAX_OPEN_ASKS: usize = 4096;
/// Bytes one app may have waiting for its writer. Each app is written to by a thread of its own, so
/// an app that stops reading (a laptop asleep with its SSH session open: sshd stops draining) holds
/// up neither Claude nor the other apps, as one blocking write under the shared locks did until TCP
/// gave up a quarter of an hour later. The price: a slow app no longer slows Claude down. Its
/// backlog absorbs a slow or briefly stalled link; an app that falls this far behind is let go and
/// reattaches once it reads again, so memory stays bounded.
const APP_BACKLOG: usize = 8 * 1024 * 1024;

/// Pictures an app asked for wait on their own account: some megabytes each and several at once,
/// they would pass for a stall next to the few bytes Claude streams.
const PICTURE_BACKLOG: usize = 96 * 1024 * 1024;

/// Every connected app. An answer goes back only to the app that asked, under the id it asked
/// with: every app counts its request ids from 1, so the server hands agentd ids of its own.
/// Any other event goes to all of them.
#[derive(Clone, Default)]
struct Clients(Arc<Mutex<Routes>>);

#[derive(Default)]
struct Routes {
    streams: Vec<App>,
    /// Server request id → the app that asked; gone once answered.
    asked: BTreeMap<u64, Ask>,
    /// Ids asked by an app that left before the answer, and whether it was a `start`. Only the
    /// answer to a start goes on, to every app: it tells them all whether the tab runs.
    orphaned: BTreeMap<u64, bool>,
    next_id: u64,
    /// `emit` may write one event in pieces; it is routed once its line is complete.
    line: Vec<u8>,
}

impl Clients {
    fn lock(&self) -> MutexGuard<'_, Routes> {
        // A panicked client thread leaves the list usable.
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The request with a server id in place of the app's, which its answer gets back.
    fn assign_id(&self, client: u64, line: &str) -> String {
        let Ok(mut request) = serde_json::from_str::<Value>(line) else { return line.to_string() };
        let Some(own) = request["id"].as_u64() else { return line.to_string() };
        let is_start = request["op"] == "start";
        let mut routes = self.lock();
        routes.next_id += 1;
        let id = routes.next_id;
        routes.asked.insert(id, Ask { client, own, is_start });
        if routes.asked.len() > MAX_OPEN_ASKS {
            routes.asked.pop_first();
        }
        request["id"] = Value::from(id);
        request.to_string()
    }

    fn leave(&self, client: u64) {
        let mut routes = self.lock();
        routes.streams.retain(|app| app.id != client);
        let gone: Vec<(u64, bool)> =
            routes.asked.iter().filter(|(_, ask)| ask.client == client).map(|(id, ask)| (*id, ask.is_start)).collect();
        for (id, is_start) in gone {
            routes.asked.remove(&id);
            routes.orphaned.insert(id, is_start);
        }
        while routes.orphaned.len() > MAX_OPEN_ASKS {
            routes.orphaned.pop_first();
        }
    }
}

struct Ask {
    client: u64,
    own: u64,
    is_start: bool,
}

/// One connected app; its writer thread takes the lines from `lines` and counts them off their backlog.
struct App {
    id: u64,
    /// Each line with the backlog it counts in
    lines: Sender<(Arc<[u8]>, Arc<AtomicUsize>)>,
    backlog: Arc<AtomicUsize>,
    pictures: Arc<AtomicUsize>,
    stream: TcpStream,
}

impl App {
    fn new(id: u64, stream: TcpStream) -> io::Result<Self> {
        let mut writer = stream.try_clone()?;
        let (lines, queued) = mpsc::channel::<(Arc<[u8]>, Arc<AtomicUsize>)>();
        thread::spawn(move || {
            for (line, backlog) in queued {
                let is_written = writer.write_all(&line).is_ok();
                backlog.fetch_sub(line.len(), Ordering::SeqCst);
                if !is_written {
                    break;
                }
            }
            // Also ends the app's reading thread, which then takes it off the list.
            let _ = writer.shutdown(Shutdown::Both);
        });
        Ok(Self { id, lines, backlog: Arc::default(), pictures: Arc::default(), stream })
    }

    /// False once the app is gone or too far behind; its connection is closed then.
    fn deliver(&self, line: &Arc<[u8]>, is_picture: bool) -> bool {
        let (backlog, limit) =
            if is_picture { (&self.pictures, PICTURE_BACKLOG) } else { (&self.backlog, APP_BACKLOG) };
        let waiting = backlog.load(Ordering::SeqCst);
        // A single line always goes, however long: a large answer (a history) is no stall.
        let is_behind = waiting > 0 && waiting + line.len() > limit;
        if !is_behind {
            backlog.fetch_add(line.len(), Ordering::SeqCst);
            if self.lines.send((Arc::clone(line), Arc::clone(backlog))).is_ok() {
                return true;
            }
        }
        // Wakes a writer stuck on the full socket.
        let _ = self.stream.shutdown(Shutdown::Both);
        false
    }
}

#[derive(Deserialize)]
struct Answer {
    id: Option<u64>,
}

impl Routes {
    fn route(&mut self, line: &[u8]) {
        // Most lines are stream events without an id: reading only the id skips building a whole
        // `Value` for each of them; the few answers are read in full below.
        let id = serde_json::from_slice::<Answer>(line).ok().and_then(|answer| answer.id);
        let Some(id) = id else { return self.broadcast(line) };
        let mut event: Value = match serde_json::from_slice(line) {
            Ok(event) => event,
            Err(_) => return self.broadcast(line),
        };
        let mut orphaned = self.orphaned.remove(&id);
        if let Some(Ask { client, own, is_start }) = self.asked.remove(&id) {
            event["id"] = Value::from(own);
            let line: Arc<[u8]> = format!("{event}\n").into_bytes().into();
            let is_picture = event["type"] == "chat_image";
            let mut is_delivered = false;
            self.streams.retain(|app| {
                app.id != client || {
                    is_delivered = app.deliver(&line, is_picture);
                    is_delivered
                }
            });
            if is_delivered {
                return;
            }
            orphaned = Some(is_start);
        }
        // The asker left. Whether a tab started (`started`, or the error or refusal that ends a
        // start) concerns every app showing it, also the asker once it reattached; any other
        // answer goes to nobody.
        if orphaned == Some(false) {
            return;
        }
        // Also a second event for an answered request: its id means nothing to any app.
        event["id"] = Value::Null;
        self.broadcast(format!("{event}\n").as_bytes());
    }

    fn broadcast(&mut self, line: &[u8]) {
        // An app that went away is dropped; the others still get the event.
        let line: Arc<[u8]> = line.into();
        self.streams.retain(|app| app.deliver(&line, false));
    }
}

impl Write for Clients {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut routes = self.lock();
        routes.line.extend_from_slice(buf);
        while let Some(end) = routes.line.iter().position(|&byte| byte == b'\n') {
            let line: Vec<u8> = routes.line.drain(..=end).collect();
            routes.route(&line);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn serve() -> io::Result<()> {
    // The port doubles as the lock: a second server on this machine stops here.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port()))?;
    // Before the first thread: it changes the environment every Claude inherits.
    #[cfg(unix)]
    crate::login_path::adopt();
    let token = uuid::Uuid::new_v4().to_string();
    write_token(&token)?;
    let clients = Clients::default();
    let daemon = Daemon::new(clients.clone());
    let (idle_daemon, idle_clients) = (Arc::clone(&daemon), clients.clone());
    thread::spawn(move || loop {
        thread::sleep(IDLE_CHECK);
        // A Claude in a terminal keeps the computer awake through this process, see `power`.
        if idle_daemon.is_idle() && !idle_daemon.power().is_holding_awake() && idle_clients.lock().streams.is_empty() {
            std::process::exit(0);
        }
    });
    for (id, stream) in (1u64..).zip(listener.incoming().filter_map(Result::ok)) {
        let (daemon, clients, token) = (Arc::clone(&daemon), clients.clone(), token.clone());
        thread::spawn(move || serve_client(&daemon, &clients, id, stream, &token));
    }
    Ok(())
}

fn serve_client(daemon: &Arc<Daemon<Clients>>, clients: &Clients, id: u64, stream: TcpStream, token: &str) {
    let Ok(mut writer) = stream.try_clone() else { return };
    let mut lines = BufReader::new(stream).lines();
    if lines.next().and_then(Result::ok).as_deref() != Some(token) {
        return;
    }
    // Before joining the list, so the reply comes ahead of any event.
    if writer.write_all(HANDSHAKE_OK).is_err() {
        return;
    }
    let Ok(app) = App::new(id, writer) else { return };
    clients.lock().streams.push(app);
    for line in lines.map_while(Result::ok) {
        daemon.request(&clients.assign_id(id, &line));
    }
    clients.leave(id);
}

/// Relays stdin and stdout to the server, starting it first when none runs.
pub fn connect() -> io::Result<()> {
    let mut server = match attach() {
        Ok(server) => server,
        Err(_) => {
            start_server()?;
            wait_for_server()?
        }
    };
    let mut from_server = server.try_clone()?;
    thread::spawn(move || {
        // Ends the relay once the server is gone, so the app sees the connection close.
        let _ = io::copy(&mut from_server, &mut io::stdout().lock());
        std::process::exit(0);
    });
    io::copy(&mut io::stdin().lock(), &mut server)?;
    Ok(())
}

fn attach() -> io::Result<TcpStream> {
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port()))?;
    let token = std::fs::read_to_string(token_path()?)?;
    writeln!(stream, "{}", token.trim())?;
    // Read by hand: a buffered reader could swallow the first events behind the reply.
    let mut reply = [0u8; HANDSHAKE_OK.len()];
    stream.read_exact(&mut reply)?;
    if &reply != HANDSHAKE_OK {
        return Err(io::Error::other("agentd server refused the token"));
    }
    Ok(stream)
}

fn wait_for_server() -> io::Result<TcpStream> {
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        thread::sleep(RETRY_DELAY);
        match attach() {
            Ok(server) => return Ok(server),
            Err(err) if Instant::now() > deadline => return Err(err),
            Err(_) => {}
        }
    }
}

/// Windows' OpenSSH ends every process the session started, even detached ones. A process
/// created through WMI is not part of the session, so it outlives the connection.
/// DETACHED_PROCESS (8): WMI otherwise gives the console exe a visible console window.
#[cfg(windows)]
fn start_server() -> io::Result<()> {
    const EXE_VAR: &str = "AGENTD_EXE";
    const WMI_CREATE: &str = "$ErrorActionPreference = 'Stop'; \
        $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly \
        -Property @{ CreateFlags = [uint32]8 }; \
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create \
        -Arguments @{ CommandLine = ([char]34 + $env:AGENTD_EXE + [char]34 + ' serve'); \
        ProcessStartupInformation = $startup }; \
        exit $result.ReturnValue";
    let status = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", WMI_CREATE])
        .env(EXE_VAR, std::env::current_exe()?)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?;
    if !status.success() {
        return Err(io::Error::other("could not start the agentd server through WMI"));
    }
    Ok(())
}

/// Its own session without a terminal, so the hangup at the end of an SSH login does not reach it,
/// and reparented to init once this relay ends. A process manager that kills the whole login
/// (systemd's `KillUserProcesses=yes`) still ends it; that needs `loginctl enable-linger`.
#[cfg(not(windows))]
fn start_server() -> io::Result<()> {
    use std::os::unix::process::CommandExt;
    let mut command = Command::new(std::env::current_exe()?);
    command.arg("serve").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // SAFETY: setsid and errno are async-signal-safe and touch no memory of the parent.
    unsafe {
        command.pre_exec(|| if libc::setsid() == -1 { Err(io::Error::last_os_error()) } else { Ok(()) });
    }
    command.spawn()?;
    Ok(())
}

fn port() -> u16 {
    std::env::var(PORT_VAR).ok().and_then(|port| port.parse().ok()).unwrap_or(DEFAULT_PORT)
}

/// Any local account can reach localhost; only the one that runs the server can read this file.
fn token_path() -> io::Result<PathBuf> {
    let home = home().ok_or_else(|| io::Error::other("home folder unknown"))?;
    Ok(home.join(APP_FOLDER).join(format!("agentd-{}.token", port())))
}

fn write_token(token: &str) -> io::Result<()> {
    let path = token_path()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(token.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An app's end of a local connection, and what the server writes to it.
    fn app() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (writer, _) = listener.accept().unwrap();
        reader.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
        (writer, reader)
    }

    fn received(reader: &mut TcpStream) -> String {
        let mut buf = [0u8; 4096];
        let read = reader.read(&mut buf).unwrap_or(0);
        String::from_utf8_lossy(&buf[..read]).into_owned()
    }

    #[test]
    fn gives_a_late_answer_for_an_app_that_left_to_nobody() {
        let clients = Clients::default();
        let ((gone, _), (stays, mut stays_reader)) = (app(), app());
        clients.lock().streams.extend([App::new(1, gone).unwrap(), App::new(2, stays).unwrap()]);
        let asked: Value = serde_json::from_str(&clients.assign_id(1, r#"{"id":1,"op":"quota"}"#)).unwrap();

        clients.leave(1);
        clients.clone().write_all(format!("{}\n", json_line(&asked["id"])).as_bytes()).unwrap();

        assert_eq!(received(&mut stays_reader), "");
    }

    #[test]
    fn gives_the_answer_to_a_start_to_every_app_once_its_asker_left() {
        let clients = Clients::default();
        let ((gone, _), (stays, mut stays_reader)) = (app(), app());
        clients.lock().streams.extend([App::new(1, gone).unwrap(), App::new(2, stays).unwrap()]);
        let start: Value = serde_json::from_str(&clients.assign_id(1, r#"{"id":4,"op":"start","tab":"t1"}"#)).unwrap();
        let send: Value = serde_json::from_str(&clients.assign_id(1, r#"{"id":5,"op":"send","tab":"t1"}"#)).unwrap();

        clients.leave(1);
        let refused = format!(r#"{{"type":"error","id":{},"tab":"t1","message":"no tab t1"}}"#, send["id"]);
        let started = format!(r#"{{"type":"started","id":{},"tab":"t1","session_id":"s1"}}"#, start["id"]);
        clients.clone().write_all(format!("{refused}\n{started}\n").as_bytes()).unwrap();

        let delivered: Value = serde_json::from_str(&received(&mut stays_reader)).unwrap();
        assert_eq!(delivered, serde_json::json!({ "type": "started", "id": null, "tab": "t1", "session_id": "s1" }));
    }

    #[test]
    fn keeps_open_asks_bounded() {
        let clients = Clients::default();
        for own in 0..(MAX_OPEN_ASKS as u64 + 10) {
            clients.assign_id(1, &format!(r#"{{"id":{own},"op":"send"}}"#));
        }

        assert_eq!(clients.lock().asked.len(), MAX_OPEN_ASKS);
    }

    #[test]
    fn pictures_an_app_asked_for_are_no_stall() {
        let clients = Clients::default();
        // Nobody reads the other end, so everything written stays in the backlog.
        let (stream, _unread) = app();
        clients.lock().streams.push(App::new(1, stream).unwrap());
        let picture = "A".repeat(APP_BACKLOG);
        for own in 0..3 {
            let asked: Value =
                serde_json::from_str(&clients.assign_id(1, &format!(r#"{{"id":{own},"op":"chat_image"}}"#))).unwrap();
            let answer = serde_json::json!({ "type": "chat_image", "id": asked["id"], "data": picture });
            clients.clone().write_all(format!("{answer}\n").as_bytes()).unwrap();
        }
        clients.clone().write_all(b"{\"type\":\"delta\"}\n").unwrap();
        assert_eq!(clients.lock().streams.len(), 1);
    }

    fn json_line(id: &Value) -> String {
        format!(r#"{{"type":"quota","id":{id},"accounts":[]}}"#)
    }
}
