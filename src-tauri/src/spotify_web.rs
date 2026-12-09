// Spotify Web API access. Errors are static strings on purpose: response bodies and serde
// messages can contain token values, so they are never formatted into an error.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

// Build-time only, so the ID never lives in the repo.
pub const CLIENT_ID: Option<&str> = option_env!("SPOTIFY_CLIENT_ID");

const LISTEN_ADDR: &str = "127.0.0.1:8898";
const REDIRECT_URI: &str = "http://127.0.0.1:8898/callback";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(120);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_BYTES: u64 = 8 * 1024;
const KEYCHAIN_SERVICE: &str = "com.avi.lyra";
const KEYCHAIN_ACCOUNT: &str = "spotify_refresh_token";
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
// Short because the poll thread waits on these calls before emitting playback.
const API_TIMEOUT: Duration = Duration::from_secs(2);
const TRANSIENT_RETRY: Duration = Duration::from_secs(60);
const TOKEN_EXPIRY_MARGIN: Duration = Duration::from_secs(60);

const SUCCESS_PAGE: &str =
    "<!doctype html><title>Lyra</title><p>Connected. You can close this tab.</p>";
const FAILURE_PAGE: &str =
    "<!doctype html><title>Lyra</title><p>Spotify connection failed. Try again from the menu bar.</p>";
const NOT_FOUND_PAGE: &str = "Not found";

// No Debug or Serialize on token types: a token must not reach a log line or an IPC payload.
#[derive(serde::Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: u64,
    // Absent when a refresh doesn't rotate the refresh token.
    refresh_token: Option<String>,
}

struct AccessToken {
    value: String,
    expires_at: Instant,
}

#[derive(serde::Deserialize)]
struct OAuthError {
    error: String,
}

#[derive(serde::Deserialize)]
struct Track {
    duration_ms: u64,
}

#[derive(Debug, PartialEq)]
pub enum TrackDuration {
    Known(u64),
    // Use the AppleScript duration.
    Unknown,
    // The refresh token was rejected, removed or unreadable; disconnected for this session.
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum CacheEntry {
    Found(u64),
    Permanent,
    Transient { retry_after: Instant },
}

#[derive(Debug, PartialEq)]
enum Failure {
    Permanent,
    Transient,
    Revoked,
    NotConnected,
}

// Mirrors the Keychain entry so the 1 s poll never has to read the Keychain to know.
static CONNECTED: AtomicBool = AtomicBool::new(false);
// Held through a refresh, so Disconnect waits for it instead of racing a rotated-token save.
static ACCESS_TOKEN: Mutex<Option<AccessToken>> = Mutex::new(None);
static DURATIONS: LazyLock<Mutex<HashMap<String, CacheEntry>>> = LazyLock::new(Default::default);

// Startup only: reads the Keychain once and seeds the in-memory connection state.
pub fn restore_connection() -> bool {
    let connected = keychain_entry()
        .and_then(|e| e.get_password().map_err(|_| "no entry"))
        .is_ok();
    CONNECTED.store(connected, Ordering::SeqCst);
    connected
}

pub fn disconnect() -> Result<(), &'static str> {
    let mut slot = ACCESS_TOKEN.lock().map_err(|_| "token state poisoned")?;
    match keychain_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(_) => return Err("keychain delete failed"),
    }
    *slot = None;
    CONNECTED.store(false, Ordering::SeqCst);
    Ok(())
}

// Blocking (up to two API_TIMEOUT calls on a cache miss); meant for the poll thread.
pub fn canonical_duration(track_id: &str) -> TrackDuration {
    if !CONNECTED.load(Ordering::SeqCst) {
        return TrackDuration::Unknown;
    }
    let cached = DURATIONS.lock().ok().and_then(|c| c.get(track_id).copied());
    if let Some(hit) = cached.and_then(|e| cache_hit(e, Instant::now())) {
        return hit;
    }
    let entry = match fetch_duration(track_id) {
        Ok(ms) => CacheEntry::Found(ms),
        Err(Failure::Permanent) => CacheEntry::Permanent,
        Err(Failure::Transient) => CacheEntry::Transient {
            retry_after: Instant::now() + TRANSIENT_RETRY,
        },
        Err(Failure::Revoked) => return TrackDuration::Revoked,
        Err(Failure::NotConnected) => return TrackDuration::Unknown,
    };
    if let Ok(mut cache) = DURATIONS.lock() {
        cache.insert(track_id.to_string(), entry);
    }
    match entry {
        CacheEntry::Found(ms) => TrackDuration::Known(ms),
        _ => TrackDuration::Unknown,
    }
}

// None means the entry has expired and the duration should be fetched again.
fn cache_hit(entry: CacheEntry, now: Instant) -> Option<TrackDuration> {
    match entry {
        CacheEntry::Found(ms) => Some(TrackDuration::Known(ms)),
        CacheEntry::Permanent => Some(TrackDuration::Unknown),
        CacheEntry::Transient { retry_after } if now < retry_after => Some(TrackDuration::Unknown),
        CacheEntry::Transient { .. } => None,
    }
}

fn fetch_duration(track_id: &str) -> Result<u64, Failure> {
    let token = current_access_token()?;
    let response = api_client()?
        .get(format!("https://api.spotify.com/v1/tracks/{track_id}"))
        .bearer_auth(token)
        .send()
        .map_err(|_| Failure::Transient)?;
    let status = response.status().as_u16();
    if status == 401 {
        // Rejected before its expiry: drop it so the next attempt refreshes.
        if let Ok(mut slot) = ACCESS_TOKEN.lock() {
            *slot = None;
        }
    }
    if !response.status().is_success() {
        return Err(failure_for_status(status));
    }
    let bytes = response.bytes().map_err(|_| Failure::Transient)?;
    serde_json::from_slice::<Track>(&bytes)
        .map(|t| t.duration_ms)
        .map_err(|_| Failure::Transient)
}

fn failure_for_status(status: u16) -> Failure {
    match status {
        // Malformed or unknown id: asking again won't change the answer.
        400 | 404 => Failure::Permanent,
        _ => Failure::Transient,
    }
}

fn current_access_token() -> Result<String, Failure> {
    let mut slot = ACCESS_TOKEN.lock().map_err(|_| Failure::Transient)?;
    // Checked under the lock: a Disconnect that finished while this waited wins.
    if !CONNECTED.load(Ordering::SeqCst) {
        return Err(Failure::NotConnected);
    }
    if let Some(token) = slot
        .as_ref()
        .filter(|t| t.expires_at > Instant::now() + TOKEN_EXPIRY_MARGIN)
    {
        return Ok(token.value.clone());
    }
    let client_id = CLIENT_ID.ok_or(Failure::NotConnected)?;
    let entry = keychain_entry().map_err(|_| Failure::Transient)?;
    let refresh_token = match entry.get_password() {
        Ok(token) => token,
        // Deleted outside the app (e.g. Keychain Access), or unreadable (e.g. the access prompt
        // was denied). Disconnect for this session without deleting, so the prompt doesn't
        // return on every track; relaunch or Connect tries again.
        Err(_) => return Err(forget_connection(&mut slot)),
    };
    let tokens = match refresh(client_id, &refresh_token) {
        Err(Failure::Revoked) => {
            let _ = entry.delete_credential();
            return Err(forget_connection(&mut slot));
        }
        result => result?,
    };
    if let Some(rotated) = &tokens.refresh_token {
        // Spotify can invalidate the old refresh token once it issues a new one.
        if entry.set_password(rotated).is_err() {
            #[cfg(debug_assertions)]
            eprintln!("Spotify: could not save rotated refresh token");
        }
    }
    let token = access_token_from(&tokens).ok_or(Failure::Transient)?;
    let value = token.value.clone();
    *slot = Some(token);
    Ok(value)
}

fn forget_connection(slot: &mut Option<AccessToken>) -> Failure {
    *slot = None;
    CONNECTED.store(false, Ordering::SeqCst);
    Failure::Revoked
}

fn refresh(client_id: &str, refresh_token: &str) -> Result<TokenResponse, Failure> {
    let response = api_client()?
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("client_id", client_id),
        ])
        .send()
        .map_err(|_| Failure::Transient)?;
    let success = response.status().is_success();
    let bytes = response.bytes().map_err(|_| Failure::Transient)?;
    if success {
        return serde_json::from_slice(&bytes).map_err(|_| Failure::Transient);
    }
    match serde_json::from_slice::<OAuthError>(&bytes) {
        // invalid_client: the app was deleted or the build has a different Client ID, so the
        // stored token can never work again.
        Ok(e) if matches!(e.error.as_str(), "invalid_grant" | "invalid_client") => {
            Err(Failure::Revoked)
        }
        _ => Err(Failure::Transient),
    }
}

// None if expires_in is too large to represent: plain addition would panic while the token
// lock is held, poisoning it for the rest of the session.
fn access_token_from(tokens: &TokenResponse) -> Option<AccessToken> {
    let expires_at = Instant::now().checked_add(Duration::from_secs(tokens.expires_in))?;
    Some(AccessToken {
        value: tokens.access_token.clone(),
        expires_at,
    })
}

fn api_client() -> Result<reqwest::blocking::Client, Failure> {
    reqwest::blocking::Client::builder()
        .timeout(API_TIMEOUT)
        .build()
        .map_err(|_| Failure::Transient)
}

// Blocking: runs the whole browser round trip, so call it off the main thread.
pub fn login() -> Result<(), &'static str> {
    let client_id = CLIENT_ID.ok_or("no client id")?;
    let verifier = random_token(32)?;
    let state = random_token(16)?;

    // Bind before opening the browser so the redirect can never arrive ahead of the listener.
    let listener = TcpListener::bind(LISTEN_ADDR).map_err(|_| "port 8898 unavailable")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "listener setup failed")?;
    open_browser(&authorize_url(
        client_id,
        &code_challenge(&verifier),
        &state,
    ))?;
    let code = wait_for_code(listener, &state, LOGIN_TIMEOUT)?;

    let tokens = exchange_code(client_id, &code, &verifier)?;
    let refresh_token = tokens.refresh_token.as_deref().ok_or("no refresh token")?;
    let mut slot = ACCESS_TOKEN.lock().map_err(|_| "token state poisoned")?;
    keychain_entry()?
        .set_password(refresh_token)
        .map_err(|_| "keychain write failed")?;
    // Keep the login's access token so the first track doesn't need a refresh; if it's
    // unusable, the first track refreshes instead.
    *slot = access_token_from(&tokens);
    CONNECTED.store(true, Ordering::SeqCst);
    Ok(())
}

fn keychain_entry() -> Result<keyring::Entry, &'static str> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(|_| "keychain unavailable")
}

fn random_token(bytes: usize) -> Result<String, &'static str> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|_| "rng failed")?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

fn code_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn authorize_url(client_id: &str, challenge: &str, state: &str) -> String {
    url::Url::parse_with_params(
        "https://accounts.spotify.com/authorize",
        &[
            ("client_id", client_id),
            ("response_type", "code"),
            ("redirect_uri", REDIRECT_URI),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge),
            ("state", state),
        ],
    )
    .expect("constant base URL is valid")
    .into()
}

fn open_browser(url: &str) -> Result<(), &'static str> {
    // Absolute path so a different `open` earlier in PATH can't receive the URL.
    std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .ok()
        .filter(|s| s.success())
        .map(|_| ())
        .ok_or("could not open browser")
}

// Takes the listener by value so the port closes as soon as the callback has been served.
fn wait_for_code(
    listener: TcpListener,
    expected_state: &str,
    timeout: Duration,
) -> Result<String, &'static str> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((stream, _)) => {
                let connection_deadline = (Instant::now() + CONNECTION_TIMEOUT).min(deadline);
                if let Some(result) = serve_connection(&stream, expected_state, connection_deadline)
                {
                    return result;
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
            }
            // A client that reset before accept, or a signal: neither affects the listener.
            Err(e)
                if matches!(
                    e.kind(),
                    ErrorKind::ConnectionAborted | ErrorKind::Interrupted
                ) => {}
            Err(_) => return Err("listener failed"),
        }
    }
    Err("login timed out")
}

// None means "not the callback" (e.g. a favicon fetch): keep listening.
fn serve_connection(
    stream: &TcpStream,
    expected_state: &str,
    deadline: Instant,
) -> Option<Result<String, &'static str>> {
    let request_line = read_request_line(stream, deadline)?;
    let Some(result) = parse_callback(&request_line, expected_state) else {
        respond(stream, "404 Not Found", NOT_FOUND_PAGE);
        return None;
    };
    match result {
        Ok(_) => respond(stream, "200 OK", SUCCESS_PAGE),
        Err(_) => respond(stream, "400 Bad Request", FAILURE_PAGE),
    }
    Some(result)
}

// Re-arms the read timeout before every read: a fixed per-read timeout lets a client that
// drips one byte at a time hold the connection far past the deadline.
struct DeadlineReader<'a> {
    stream: &'a TcpStream,
    deadline: Instant,
}

impl Read for DeadlineReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        // set_read_timeout rejects a zero duration.
        if remaining.is_zero() {
            return Err(ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(remaining))?;
        let mut stream = self.stream;
        stream.read(buf)
    }
}

fn read_request_line(stream: &TcpStream, deadline: Instant) -> Option<String> {
    // Accepted sockets inherit the listener's non-blocking flag on macOS.
    stream.set_nonblocking(false).ok()?;
    let mut reader = BufReader::new(DeadlineReader { stream, deadline }.take(MAX_REQUEST_BYTES));
    let mut request_line = String::new();
    reader.read_line(&mut request_line).ok()?;
    // Drain the headers: closing with unread bytes sends a reset before the page renders.
    let mut header = String::new();
    while reader.read_line(&mut header).unwrap_or(0) > 2 {
        header.clear();
    }
    Some(request_line)
}

fn respond(mut stream: &TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

// None when the request is not for /callback.
fn parse_callback(
    request_line: &str,
    expected_state: &str,
) -> Option<Result<String, &'static str>> {
    let target = request_line
        .strip_prefix("GET ")?
        .split(' ')
        .next()
        .filter(|t| t.starts_with('/'))?;
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    if url.path() != "/callback" {
        return None;
    }
    let param = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    Some(if param("state").as_deref() != Some(expected_state) {
        Err("state mismatch")
    } else if param("error").is_some() {
        Err("authorization denied")
    } else {
        param("code")
            .filter(|c| !c.is_empty())
            .ok_or("no code in callback")
    })
}

fn exchange_code(
    client_id: &str,
    code: &str,
    verifier: &str,
) -> Result<TokenResponse, &'static str> {
    let response = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "http client failed")?
        .post(TOKEN_URL)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", REDIRECT_URI),
            ("client_id", client_id),
            ("code_verifier", verifier),
        ])
        .send()
        .map_err(|_| "token request failed")?;
    if !response.status().is_success() {
        return Err("token request rejected");
    }
    let bytes = response.bytes().map_err(|_| "token response unreadable")?;
    serde_json::from_slice(&bytes).map_err(|_| "token response malformed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_appendix_b() {
        assert_eq!(
            code_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn callback_with_matching_state_yields_code() {
        let line = "GET /callback?code=abc123&state=s1 HTTP/1.1\r\n";
        assert_eq!(parse_callback(line, "s1"), Some(Ok("abc123".to_string())));
    }

    #[test]
    fn callback_with_wrong_state_is_rejected() {
        let line = "GET /callback?code=abc123&state=forged HTTP/1.1\r\n";
        assert_eq!(parse_callback(line, "s1"), Some(Err("state mismatch")));
    }

    #[test]
    fn callback_with_error_is_rejected() {
        let line = "GET /callback?error=access_denied&state=s1 HTTP/1.1\r\n";
        assert_eq!(
            parse_callback(line, "s1"),
            Some(Err("authorization denied"))
        );
    }

    #[test]
    fn callback_without_code_is_rejected() {
        let line = "GET /callback?state=s1 HTTP/1.1\r\n";
        assert_eq!(parse_callback(line, "s1"), Some(Err("no code in callback")));
    }

    #[test]
    fn found_and_permanent_entries_last_for_the_session() {
        let much_later = Instant::now() + Duration::from_secs(24 * 3600);
        assert_eq!(
            cache_hit(CacheEntry::Found(196_000), much_later),
            Some(TrackDuration::Known(196_000))
        );
        assert_eq!(
            cache_hit(CacheEntry::Permanent, much_later),
            Some(TrackDuration::Unknown)
        );
    }

    #[test]
    fn transient_entries_expire() {
        let now = Instant::now();
        let entry = CacheEntry::Transient {
            retry_after: now + TRANSIENT_RETRY,
        };
        assert_eq!(cache_hit(entry, now), Some(TrackDuration::Unknown));
        assert_eq!(cache_hit(entry, now + TRANSIENT_RETRY), None);
    }

    #[test]
    fn only_bad_or_unknown_ids_fail_permanently() {
        assert_eq!(failure_for_status(400), Failure::Permanent);
        assert_eq!(failure_for_status(404), Failure::Permanent);
        for status in [401, 403, 429, 500, 503] {
            assert_eq!(failure_for_status(status), Failure::Transient, "{status}");
        }
    }

    #[test]
    fn unrepresentable_expiry_gives_no_token_instead_of_panicking() {
        let tokens = TokenResponse {
            access_token: "t".to_string(),
            expires_in: u64::MAX,
            refresh_token: None,
        };
        assert!(access_token_from(&tokens).is_none());
    }

    #[test]
    fn silent_connection_is_dropped_at_login_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();

        let started = Instant::now();
        let result = wait_for_code(listener, "s1", Duration::from_secs(1));

        assert_eq!(result, Err("login timed out"));
        // Well under the 5 s connection timeout: the login deadline capped the read.
        assert!(started.elapsed() < Duration::from_secs(3));
        // The server closed its end: the client sees EOF, not a hang.
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        assert_eq!(client.read(&mut [0u8; 1]).unwrap(), 0);
    }

    #[test]
    fn non_callback_requests_are_ignored() {
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1\r\n", "s1"), None);
        assert_eq!(
            parse_callback("POST /callback?code=a&state=s1 HTTP/1.1\r\n", "s1"),
            None
        );
        assert_eq!(
            parse_callback("GET @evil.com/callback?code=a&state=s1 HTTP/1.1\r\n", "s1"),
            None
        );
    }
}
