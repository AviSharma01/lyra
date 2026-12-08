// Spotify Web API access. Errors are static strings on purpose: response bodies and serde
// messages can contain token values, so they are never formatted into an error.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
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

const SUCCESS_PAGE: &str =
    "<!doctype html><title>Lyra</title><p>Connected. You can close this tab.</p>";
const FAILURE_PAGE: &str =
    "<!doctype html><title>Lyra</title><p>Spotify connection failed. Try again from the menu bar.</p>";
const NOT_FOUND_PAGE: &str = "Not found";

// No Debug or Serialize: the token must not reach a log line or an IPC payload.
#[derive(serde::Deserialize)]
struct TokenResponse {
    refresh_token: String,
}

pub fn is_connected() -> bool {
    keychain_entry()
        .and_then(|e| e.get_password().map_err(|_| "no entry"))
        .is_ok()
}

pub fn disconnect() -> Result<(), &'static str> {
    match keychain_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("keychain delete failed"),
    }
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

    let refresh_token = exchange_code(client_id, &code, &verifier)?;
    keychain_entry()?
        .set_password(&refresh_token)
        .map_err(|_| "keychain write failed")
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

fn exchange_code(client_id: &str, code: &str, verifier: &str) -> Result<String, &'static str> {
    let response = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "http client failed")?
        .post("https://accounts.spotify.com/api/token")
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
    let body: TokenResponse =
        serde_json::from_slice(&bytes).map_err(|_| "token response malformed")?;
    Ok(body.refresh_token)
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
