// The notch hub's live feed: a Unix socket that streams Lyra's state as JSON lines and takes a
// fixed list of commands back. Same-user only, never a network port. Knows nothing of Tauri, so
// the tests run it on a temp folder.
use serde::Deserialize;
use serde_json::Value;
use std::fs::File;
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

// std's own peer_cred is still nightly-only.
extern "C" {
    fn getpeereid(socket: i32, euid: *mut u32, egid: *mut u32) -> i32;
    fn geteuid() -> u32;
}

fn peer_uid(stream: &UnixStream) -> Option<u32> {
    let (mut uid, mut gid) = (0, 0);
    let result = unsafe { getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
    (result == 0).then_some(uid)
}

const MAX_CLIENTS: usize = 4;
// About a minute of ticks. A client further behind than this is dropped, not waited for.
const MAX_QUEUED: usize = 64;
const MAX_LINE_BYTES: u64 = 64 * 1024;
// In a row: a hub that only sends the odd unknown command stays connected.
const MAX_BAD_LINES: u32 = 10;
// Each playback command costs an osascript run, and queued ones outlive the client.
const COMMANDS_PER_SECOND: f64 = 10.0;
const COMMAND_BURST: f64 = 20.0;

#[derive(Debug, PartialEq, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    PlayPause,
    Next,
    Previous,
    Seek { position_ms: u64 },
    ShowPanel,
    HidePanel,
    Retranslate,
}

#[derive(Deserialize)]
struct Envelope {
    v: u32,
    #[serde(flatten)]
    command: Command,
}

fn parse_command(line: &[u8]) -> Option<Command> {
    serde_json::from_slice::<Envelope>(line)
        .ok()
        .filter(|envelope| envelope.v == 1)
        .map(|envelope| envelope.command)
}

// A token bucket.
struct RateLimit {
    tokens: f64,
    refilled: Instant,
}

impl RateLimit {
    fn new(now: Instant) -> Self {
        Self {
            tokens: COMMAND_BURST,
            refilled: now,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        let earned = now.duration_since(self.refilled).as_secs_f64() * COMMANDS_PER_SECOND;
        self.tokens = (self.tokens + earned).min(COMMAND_BURST);
        self.refilled = now;
        let allowed = self.tokens >= 1.0;
        if allowed {
            self.tokens -= 1.0;
        }
        allowed
    }
}

type OnCommand = Arc<dyn Fn(Command) + Send + Sync>;

struct Client {
    id: u64,
    queue: SyncSender<Arc<str>>,
    stream: UnixStream,
}

impl Client {
    // Ends both of the client's threads, even one blocked on a write.
    fn close(&self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}

#[derive(Default)]
struct Feed {
    // The newest line of each message type: a new client's snapshot. Kept while the bridge is off.
    latest: Vec<(String, Arc<str>)>,
    clients: Vec<Client>,
    next_id: u64,
}

struct Server {
    path: PathBuf,
    stopped: Arc<AtomicBool>,
    // Makes the socket file ours to remove; released when dropped.
    _lock: File,
}

pub struct Bridge {
    feed: Arc<Mutex<Feed>>,
    server: Mutex<Option<Server>>,
    allowed_uid: u32,
}

// thread::spawn panics when the system is out of threads.
fn spawn(work: impl FnOnce() + Send + 'static) -> io::Result<()> {
    std::thread::Builder::new().spawn(work).map(|_| ())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl Bridge {
    pub fn new() -> Self {
        Self::for_uid(unsafe { geteuid() })
    }

    fn for_uid(allowed_uid: u32) -> Self {
        Self {
            feed: Arc::default(),
            server: Mutex::new(None),
            allowed_uid,
        }
    }

    pub fn is_running(&self) -> bool {
        lock(&self.server).is_some()
    }

    pub fn start(
        &self,
        path: &Path,
        on_command: impl Fn(Command) + Send + Sync + 'static,
    ) -> io::Result<()> {
        let mut server = lock(&self.server);
        if server.is_some() {
            return Ok(());
        }
        let (listener, lock) = bind(path)?;
        let stopped = Arc::new(AtomicBool::new(false));
        let running = Server {
            path: path.to_path_buf(),
            stopped: stopped.clone(),
            _lock: lock,
        };
        let feed = self.feed.clone();
        let allowed_uid = self.allowed_uid;
        let on_command: OnCommand = Arc::new(on_command);
        let accepting = spawn(move || {
            for stream in listener.incoming() {
                if stopped.load(Ordering::SeqCst) {
                    return;
                }
                match stream {
                    Ok(stream) if peer_uid(&stream) == Some(allowed_uid) => {
                        let _ = add_client(&feed, stream, &stopped, on_command.clone());
                    }
                    Ok(_) => {}
                    // Out of file descriptors, say: don't spin.
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            }
        });
        if let Err(e) = accepting {
            let _ = std::fs::remove_file(path);
            return Err(e);
        }
        *server = Some(running);
        Ok(())
    }

    pub fn stop(&self) {
        let Some(server) = lock(&self.server).take() else {
            return;
        };
        server.stopped.store(true, Ordering::SeqCst);
        // accept() only returns for a connection, so make one; the thread then sees the flag.
        let _ = UnixStream::connect(&server.path);
        let _ = std::fs::remove_file(&server.path);
        for client in lock(&self.feed).clients.drain(..) {
            client.close();
        }
    }

    // Never blocks on a client. One whose queue is full is dropped; it gets a fresh snapshot
    // when it reconnects.
    pub fn publish(&self, messages: Vec<Value>) {
        let mut feed = lock(&self.feed);
        for message in messages {
            let Some(kind) = message["type"].as_str() else {
                continue;
            };
            let line: Arc<str> = format!("{message}\n").into();
            match feed.latest.iter_mut().find(|(k, _)| k == kind) {
                Some((_, latest)) => *latest = line.clone(),
                None => feed.latest.push((kind.to_string(), line.clone())),
            }
            feed.clients.retain(|client| {
                let queued = client.queue.try_send(line.clone()).is_ok();
                if !queued {
                    client.close();
                }
                queued
            });
        }
    }
}

// The folder is closed to other users before the socket exists, so the moment between bind and
// the socket's own chmod is covered.
fn bind(path: &Path) -> io::Result<(UnixListener, File)> {
    let folder = path.parent().ok_or(ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(folder)?;
    std::fs::set_permissions(folder, PermissionsExt::from_mode(0o700))?;
    let lock = lock_file(&path.with_extension("lock"))?;
    remove_stale(path)?;
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, PermissionsExt::from_mode(0o600))?;
    Ok((listener, lock))
}

// Held by the one Lyra that serves the socket; the system releases it on a crash. The file itself
// is never deleted: a second Lyra could then lock a new one while the first still holds the old.
fn lock_file(path: &Path) -> io::Result<File> {
    let file = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    file.try_lock()?;
    Ok(file)
}

// A quit or crash leaves the socket file behind. Only called with the lock held, so no other Lyra
// is serving it. Anything but a socket isn't ours to delete.
fn remove_stale(path: &Path) -> io::Result<()> {
    let file_type = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata.file_type(),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !file_type.is_socket() {
        return Err(ErrorKind::AlreadyExists.into());
    }
    std::fs::remove_file(path)
}

fn add_client(
    feed: &Arc<Mutex<Feed>>,
    stream: UnixStream,
    stopped: &Arc<AtomicBool>,
    on_command: OnCommand,
) -> io::Result<()> {
    let mut writer = stream.try_clone()?;
    let reader = stream.try_clone()?;
    let (queue, lines) = sync_channel::<Arc<str>>(MAX_QUEUED);
    let id = {
        let mut feed = lock(feed);
        // Checked under the lock that stop() clears the clients with, so none slips in after.
        if stopped.load(Ordering::SeqCst) || feed.clients.len() >= MAX_CLIENTS {
            return Ok(());
        }
        // Snapshot and registration under one lock: no change is missed or sent before it.
        for (_, line) in &feed.latest {
            let _ = queue.try_send(line.clone());
        }
        let id = feed.next_id;
        feed.next_id += 1;
        feed.clients.push(Client { id, queue, stream });
        id
    };
    let writing = spawn(move || {
        for line in lines {
            if writer.write_all(line.as_bytes()).is_err() {
                break;
            }
        }
        // Also ends the reader below, which removes the client.
        let _ = writer.shutdown(Shutdown::Both);
    });
    let reader_feed = feed.clone();
    let stopped = stopped.clone();
    let started = writing.and_then(|()| {
        spawn(move || {
            read_commands(reader, &stopped, &*on_command);
            remove_client(&reader_feed, id);
        })
    });
    if started.is_err() {
        remove_client(feed, id);
    }
    started
}

fn remove_client(feed: &Mutex<Feed>, id: u64) {
    lock(feed).clients.retain(|client| {
        if client.id == id {
            client.close();
        }
        client.id != id
    });
}

// Returns when the client hangs up or keeps sending junk, or the bridge stops.
fn read_commands(stream: impl Read, stopped: &AtomicBool, on_command: &dyn Fn(Command)) {
    let mut reader = BufReader::new(stream);
    let mut rate = RateLimit::new(Instant::now());
    let mut line = Vec::new();
    let mut bad_lines = 0;
    // Inside an over-long line, whose pieces are dropped until its newline.
    let mut skipping = false;
    while bad_lines < MAX_BAD_LINES {
        line.clear();
        let read = reader
            .by_ref()
            .take(MAX_LINE_BYTES)
            .read_until(b'\n', &mut line);
        if !matches!(read, Ok(n) if n > 0) {
            return;
        }
        let complete = line.ends_with(b"\n");
        let command = if complete && !skipping {
            parse_command(&line)
        } else {
            None
        };
        skipping = !complete;
        match command {
            Some(command) => {
                bad_lines = 0;
                // Lines read before the hang-up are still in the buffer.
                if stopped.load(Ordering::SeqCst) {
                    return;
                }
                if rate.allow(Instant::now()) {
                    on_command(command);
                }
            }
            None => bad_lines += 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::AtomicU32;
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};

    fn parse(line: &str) -> Option<Command> {
        parse_command(line.as_bytes())
    }

    #[test]
    fn every_command_parses() {
        for (kind, command) in [
            ("playPause", Command::PlayPause),
            ("next", Command::Next),
            ("previous", Command::Previous),
            ("showPanel", Command::ShowPanel),
            ("hidePanel", Command::HidePanel),
            ("retranslate", Command::Retranslate),
        ] {
            assert_eq!(
                parse(&format!(r#"{{"v":1,"type":"{kind}"}}"#)),
                Some(command)
            );
        }
        assert_eq!(
            parse(r#"{"v":1,"type":"seek","positionMs":1500}"#),
            Some(Command::Seek { position_ms: 1500 })
        );
    }

    #[test]
    fn anything_else_is_refused() {
        for line in [
            "",
            "playPause",
            "[]",
            r#"{"v":1}"#,
            r#"{"v":1,"type":"quit"}"#,
            r#"{"v":1,"type":"PlayPause"}"#,
            r#"{"type":"playPause"}"#,
            r#"{"v":2,"type":"playPause"}"#,
            r#"{"v":"1","type":"playPause"}"#,
            r#"{"v":1,"type":"seek"}"#,
            r#"{"v":1,"type":"seek","positionMs":-1}"#,
            r#"{"v":1,"type":"seek","positionMs":1.5}"#,
            r#"{"v":1,"type":"seek","positionMs":"1500"}"#,
            r#"{"v":1,"type":"seek","positionMs":null}"#,
        ] {
            assert_eq!(parse(line), None, "{line}");
        }
    }

    // A running bridge in its own temp folder, removed at the end.
    struct Fixture {
        bridge: Bridge,
        folder: PathBuf,
        path: PathBuf,
        commands: Receiver<Command>,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.bridge.stop();
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    fn temp_folder() -> PathBuf {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("lyra-bridge-{}-{n}", std::process::id()))
    }

    fn running(bridge: Bridge) -> Fixture {
        let folder = temp_folder();
        let path = folder.join("bridge.sock");
        let (sender, commands) = channel();
        bridge
            .start(&path, move |c| sender.send(c).unwrap())
            .unwrap();
        Fixture {
            bridge,
            folder,
            path,
            commands,
        }
    }

    fn track(title: &str) -> Value {
        json!({"v": 1, "type": "track", "title": title})
    }

    fn tick(ms: u64) -> Value {
        json!({"v": 1, "type": "tick", "positionMs": ms})
    }

    impl Fixture {
        fn connect(&self) -> BufReader<UnixStream> {
            let stream = UnixStream::connect(&self.path).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            BufReader::new(stream)
        }

        fn command(&self) -> Option<Command> {
            self.commands.recv_timeout(Duration::from_secs(5)).ok()
        }
    }

    fn next(client: &mut BufReader<UnixStream>) -> Value {
        let mut line = String::new();
        client.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    // Hung up, as opposed to still open with nothing to read (a timeout). A hang-up with unread
    // input can also arrive as a reset.
    fn is_closed(client: &mut BufReader<UnixStream>) -> bool {
        match client.read(&mut [0; 16]) {
            Ok(n) => n == 0,
            Err(e) => matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe),
        }
    }

    fn send(client: &mut BufReader<UnixStream>, line: &str) {
        client
            .get_mut()
            .write_all(format!("{line}\n").as_bytes())
            .unwrap();
    }

    const PLAY_PAUSE: &str = r#"{"v":1,"type":"playPause"}"#;

    #[test]
    fn a_client_gets_the_latest_state_then_changes_and_can_send_commands() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("A"), tick(1)]);
        f.bridge.publish(vec![tick(2)]);
        let mut client = f.connect();
        assert_eq!(next(&mut client), track("A"));
        assert_eq!(next(&mut client), tick(2));

        f.bridge.publish(vec![tick(3)]);
        assert_eq!(next(&mut client), tick(3));

        send(&mut client, PLAY_PAUSE);
        assert_eq!(f.command(), Some(Command::PlayPause));
    }

    #[test]
    fn newlines_in_the_lyrics_stay_inside_one_line() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("two\nlines"), tick(1)]);
        let mut client = f.connect();
        assert_eq!(next(&mut client), track("two\nlines"));
        assert_eq!(next(&mut client), tick(1));
    }

    #[test]
    fn socket_and_folder_are_closed_to_other_users() {
        let f = running(Bridge::new());
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&f.path), 0o600);
        assert_eq!(mode(&f.folder), 0o700);
    }

    #[test]
    fn an_existing_open_folder_is_closed_to_other_users() {
        let folder = temp_folder();
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::set_permissions(&folder, PermissionsExt::from_mode(0o755)).unwrap();
        bind(&folder.join("bridge.sock")).unwrap();
        let mode = std::fs::metadata(&folder).unwrap().permissions().mode() & 0o777;
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(mode, 0o700);
    }

    #[test]
    fn another_user_is_hung_up_on_without_data() {
        let f = running(Bridge::for_uid(unsafe { geteuid() } + 1));
        f.bridge.publish(vec![track("A")]);
        assert!(is_closed(&mut f.connect()));
    }

    #[test]
    fn a_fifth_client_is_refused_until_one_leaves() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("A")]);
        let mut clients: Vec<_> = (0..MAX_CLIENTS).map(|_| f.connect()).collect();
        for client in &mut clients {
            next(client);
        }
        assert!(is_closed(&mut f.connect()));

        clients.pop();
        // The bridge notices the hang-up on its own thread.
        let mut waited = 0;
        while lock(&f.bridge.feed).clients.len() == MAX_CLIENTS && waited < 500 {
            std::thread::sleep(Duration::from_millis(10));
            waited += 1;
        }
        assert_eq!(next(&mut f.connect()), track("A"));
    }

    #[test]
    fn a_client_that_stops_reading_is_dropped_without_blocking() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("A")]);
        let mut client = f.connect();
        next(&mut client);
        // Larger than the socket buffer, so the writer gets stuck and the queue fills.
        let big = track(&"x".repeat(1024 * 1024));
        for _ in 0..MAX_QUEUED + 2 {
            f.bridge.publish(vec![big.clone()]);
        }
        assert!(lock(&f.bridge.feed).clients.is_empty());
    }

    #[test]
    fn an_oversize_line_is_skipped_whole() {
        let f = running(Bridge::new());
        let mut client = f.connect();
        // The tail past the limit is a valid command, and must not run as one.
        let padding = " ".repeat(MAX_LINE_BYTES as usize);
        send(&mut client, &format!(r#"{padding}{{"v":1,"type":"next"}}"#));
        send(&mut client, PLAY_PAUSE);
        assert_eq!(f.command(), Some(Command::PlayPause));
    }

    #[test]
    fn junk_is_ignored_until_there_is_too_much_in_a_row() {
        let f = running(Bridge::new());
        let mut client = f.connect();
        for _ in 0..3 {
            for _ in 0..MAX_BAD_LINES - 1 {
                send(&mut client, "junk");
            }
            send(&mut client, PLAY_PAUSE);
            assert_eq!(f.command(), Some(Command::PlayPause));
        }
        for _ in 0..MAX_BAD_LINES {
            send(&mut client, "junk");
        }
        assert!(is_closed(&mut client));
    }

    #[test]
    fn the_rate_limit_allows_a_burst_then_refills_up_to_it() {
        let start = Instant::now();
        let mut rate = RateLimit::new(start);
        let mut allowed = |ms| {
            let now = start + Duration::from_millis(ms);
            (0..100).filter(|_| rate.allow(now)).count()
        };
        assert_eq!(allowed(0), 20);
        assert_eq!(allowed(50), 0);
        assert_eq!(allowed(1050), 10);
        assert_eq!(allowed(60_000), 20);
    }

    #[test]
    fn commands_over_the_limit_are_dropped_but_not_the_client() {
        let lines = format!("{PLAY_PAUSE}\n").repeat(2000);
        let mut input = lines.as_bytes();
        let ran = AtomicU32::new(0);
        read_commands(&mut input, &AtomicBool::new(false), &|_| {
            ran.fetch_add(1, Ordering::SeqCst);
        });
        // Room for a slow machine, which earns a few more while it reads.
        assert!((20..60).contains(&ran.into_inner()));
        assert!(input.is_empty(), "hung up before the end");
    }

    #[test]
    fn nothing_runs_after_the_bridge_stops() {
        let folder = temp_folder();
        let path = folder.join("bridge.sock");
        let (ran, commands) = channel();
        let (release, held) = channel::<()>();
        let held = Mutex::new(held);
        let bridge = Bridge::new();
        bridge
            .start(&path, move |c| {
                ran.send(c).unwrap();
                let _ = lock(&held).recv();
            })
            .unwrap();
        let mut client = UnixStream::connect(&path).unwrap();
        // One write, so the rest are already buffered while the first one runs.
        client
            .write_all(format!("{PLAY_PAUSE}\n").repeat(5).as_bytes())
            .unwrap();
        let wait = Duration::from_secs(5);
        assert_eq!(commands.recv_timeout(wait), Ok(Command::PlayPause));
        bridge.stop();
        drop(release);
        // Disconnected, not a timeout: every bridge thread has ended.
        let after = commands.recv_timeout(wait);
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(after, Err(RecvTimeoutError::Disconnected));
    }

    #[test]
    fn a_stale_socket_is_replaced() {
        let folder = temp_folder();
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("bridge.sock");
        drop(UnixListener::bind(&path).unwrap());
        assert!(path.exists());
        let result = bind(&path);
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(result.is_ok());
    }

    #[test]
    fn a_live_socket_is_left_to_its_owner() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("A")]);
        let second = Bridge::new();
        assert!(second.start(&f.path, |_| {}).is_err());
        assert!(!second.is_running());
        assert_eq!(next(&mut f.connect()), track("A"));
    }

    // However dead the socket looks: the lock decides, not whether something answers.
    #[test]
    fn only_the_lock_holder_touches_the_socket() {
        let f = running(Bridge::new());
        std::fs::remove_file(&f.path).unwrap();
        drop(UnixListener::bind(&f.path).unwrap());
        let second = Bridge::new();
        assert!(second.start(&f.path, |_| {}).is_err());
        second.stop();
        assert!(f.path.exists());

        f.bridge.stop();
        assert!(!f.path.exists());
        second.start(&f.path, |_| {}).unwrap();
        second.publish(vec![track("B")]);
        assert_eq!(next(&mut f.connect()), track("B"));
        second.stop();
    }

    #[test]
    fn of_two_bridges_starting_together_one_wins_and_is_reachable() {
        let folder = temp_folder();
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("bridge.sock");
        for _ in 0..100 {
            drop(UnixListener::bind(&path).unwrap());
            let bridges = [Bridge::new(), Bridge::new()];
            std::thread::scope(|s| {
                for bridge in &bridges {
                    s.spawn(|| bridge.start(&path, |_| {}));
                }
            });
            assert_eq!(bridges.iter().filter(|b| b.is_running()).count(), 1);
            assert!(UnixStream::connect(&path).is_ok());
            bridges.iter().for_each(Bridge::stop);
            assert!(!path.exists());
        }
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_file_that_is_not_a_socket_is_never_deleted() {
        let folder = temp_folder();
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("bridge.sock");
        std::fs::write(&path, "keep").unwrap();
        let result = bind(&path);
        let content = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(result.is_err());
        assert_eq!(content, "keep");
    }

    #[test]
    fn stopping_hangs_up_and_removes_the_socket_and_it_can_start_again() {
        let f = running(Bridge::new());
        f.bridge.publish(vec![track("A")]);
        let mut client = f.connect();
        next(&mut client);
        f.bridge.stop();
        assert!(!f.bridge.is_running());
        assert!(is_closed(&mut client));
        assert!(!f.path.exists());

        // Changes while off are in the next snapshot.
        f.bridge.publish(vec![track("B")]);
        f.bridge.start(&f.path, |_| {}).unwrap();
        assert_eq!(next(&mut f.connect()), track("B"));
    }
}
