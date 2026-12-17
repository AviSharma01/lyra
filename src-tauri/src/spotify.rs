use std::io::Read;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, serde::Serialize)]
pub struct SpotifyState {
    pub track: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: u64,
    pub position_ms: u64,
    pub state: String,
    pub artwork_data: Option<String>,
    // Rust-only: used to look up the canonical duration, kept out of the playback payload.
    #[serde(skip)]
    pub track_id: Option<String>,
}

pub fn parse_output(output: &str) -> Option<SpotifyState> {
    let output = output.trim();
    if output.is_empty() {
        return None;
    }
    let mut lines = output.lines();
    let track = lines.next()?.to_string();
    let artist = lines.next()?.to_string();
    let album = lines.next()?.to_string();
    let duration_ms: u64 = lines.next()?.trim().parse().ok()?;
    let position_secs: f64 = lines.next()?.trim().parse().ok()?;
    let position_ms = (position_secs * 1000.0) as u64;
    let state = lines.next()?.trim().to_string();
    Some(SpotifyState {
        track,
        artist,
        album,
        duration_ms,
        position_ms,
        state,
        artwork_data: None,
        track_id: None,
    })
}

// Only `spotify:track:<base62 id>` names a catalog track; episodes and local files don't.
// The base62 check also makes the id safe to put in a URL path.
pub fn parse_track_id(uri: &str) -> Option<&str> {
    uri.strip_prefix("spotify:track:")
        .filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()))
}

// Spotify's image CDNs (i.scdn.co included); any other host is never fetched.
const ARTWORK_HOST_SUFFIXES: [&str; 2] = [".scdn.co", ".spotifycdn.com"];
// Short because the poll thread waits on this before emitting playback.
const ARTWORK_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_ARTWORK_BYTES: u64 = 2 * 1024 * 1024;
const ARTWORK_RETRY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq)]
enum Artwork {
    Found(String),
    // The server's own answer: no usable image at this URL.
    Missing,
    // Offline, timed out or a server error: worth asking again later.
    Transient { retry_after: Instant },
}

// Only the current URL is kept, so every tick of the same track is a cache hit.
static ARTWORK_CACHE: Mutex<Option<(String, Artwork)>> = Mutex::new(None);

fn fetch_artwork(url: &str) -> Option<String> {
    let cached = ARTWORK_CACHE.lock().ok().and_then(|guard| {
        guard
            .as_ref()
            .filter(|(cached_url, _)| cached_url == url)
            .map(|(_, art)| art.clone())
    });
    if let Some(hit) = cached.and_then(|art| artwork_hit(art, Instant::now())) {
        return hit;
    }
    let art = match download_artwork(url) {
        Ok(Some(data_url)) => Artwork::Found(data_url),
        Ok(None) => Artwork::Missing,
        Err(()) => Artwork::Transient {
            retry_after: Instant::now() + ARTWORK_RETRY,
        },
    };
    if let Ok(mut guard) = ARTWORK_CACHE.lock() {
        *guard = Some((url.to_string(), art.clone()));
    }
    artwork_hit(art, Instant::now()).flatten()
}

// None means the entry has expired and the artwork should be fetched again.
fn artwork_hit(art: Artwork, now: Instant) -> Option<Option<String>> {
    match art {
        Artwork::Found(data_url) => Some(Some(data_url)),
        Artwork::Missing => Some(None),
        Artwork::Transient { retry_after } if now < retry_after => Some(None),
        Artwork::Transient { .. } => None,
    }
}

// Parsed, not prefix-matched, so userinfo or look-alike hosts can't pass.
fn is_allowed_artwork_url(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| ARTWORK_HOST_SUFFIXES.iter().any(|s| host.ends_with(s)))
}

fn is_transient_status(status: u16) -> bool {
    matches!(status, 408 | 429) || status >= 500
}

// Err: try again later. Ok(None): this URL has no usable image.
fn download_artwork(url: &str) -> Result<Option<String>, ()> {
    let response = reqwest::blocking::Client::builder()
        .timeout(ARTWORK_TIMEOUT)
        // A redirect could leave the allowed origin.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ())?
        .get(url)
        .send()
        .map_err(|_| ())?;
    let status = response.status().as_u16();
    if is_transient_status(status) {
        return Err(());
    }
    if !response.status().is_success() {
        return Ok(None);
    }

    // Capture content-type before the body read consumes the response.
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("image/"))
        .unwrap_or_else(|| "image/jpeg".to_string());

    // One byte past the cap is enough to tell an oversized image apart.
    let mut bytes = Vec::new();
    response
        .take(MAX_ARTWORK_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| ())?;
    if bytes.is_empty() || bytes.len() as u64 > MAX_ARTWORK_BYTES {
        return Ok(None);
    }

    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Some(format!("data:{};base64,{}", mime, encoded)))
}

// Playback controls from the panel. Seek takes a number only; no caller text reaches a script.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Control {
    PlayPause,
    Next,
    Previous,
    Seek { position_ms: u64 },
}

// The "is running" guard keeps a control from launching Spotify when it's closed.
pub fn control_script(control: Control) -> String {
    let verb = match control {
        Control::PlayPause => "playpause".to_string(),
        Control::Next => "next track".to_string(),
        Control::Previous => "previous track".to_string(),
        // Integer formatting: no float rounding and no locale decimal separator.
        Control::Seek { position_ms } => format!(
            "set player position to {}.{:03}",
            position_ms / 1000,
            position_ms % 1000
        ),
    };
    format!(
        "if application \"Spotify\" is running then\n\
         tell application \"Spotify\" to {verb}\n\
         end if"
    )
}

// One script at a time, so a poll never reads Spotify midway through a control and then
// emits a position from before it.
static SCRIPT_LOCK: Mutex<()> = Mutex::new(());

fn run_osascript(script: &str) -> Option<std::process::Output> {
    let _guard = SCRIPT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    std::process::Command::new("osascript")
        .arg("-e")
        .arg(script)
        .output()
        .ok()
}

pub fn run_control(control: Control) -> Result<(), String> {
    let output = run_osascript(&control_script(control)).ok_or("osascript did not run")?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[cfg(target_os = "macos")]
pub fn fetch_playback() -> Option<SpotifyState> {
    let script = r#"
        if application "Spotify" is running then
            tell application "Spotify"
                set t to name of current track
                set a to artist of current track
                set al to album of current track
                set d to (duration of current track) as string
                set p to (player position) as string
                set s to (player state) as string
                set aw to artwork url of current track
                set i to id of current track
                return t & linefeed & a & linefeed & al & linefeed & d & linefeed & p & linefeed & s & linefeed & aw & linefeed & i
            end tell
        end if
    "#;

    // The artwork download below stays outside the lock, so a control never waits on it.
    let output = run_osascript(script)?;

    let text = String::from_utf8_lossy(&output.stdout);
    let text = text.trim();

    // Split at 6 lines for parse_output; 7th line is the artwork URL, 8th the track URI.
    let all_lines: Vec<&str> = text.lines().collect();
    if all_lines.len() < 6 {
        return None;
    }
    let six_line_text = all_lines[..6].join("\n");
    let artwork_url = all_lines
        .get(6)
        .map(|s| s.trim())
        .filter(|s| is_allowed_artwork_url(s));

    let mut state = parse_output(&six_line_text)?;
    state.artwork_data = artwork_url.and_then(fetch_artwork);
    state.track_id = all_lines
        .get(7)
        .and_then(|s| parse_track_id(s.trim()))
        .map(String::from);
    Some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_playing_track() {
        let raw = "夜に駆ける\nYOASOBI\nThe Book\n234000\n47.382\nplaying\n";
        let state = parse_output(raw).expect("should parse");
        assert_eq!(state.track, "夜に駆ける");
        assert_eq!(state.artist, "YOASOBI");
        assert_eq!(state.album, "The Book");
        assert_eq!(state.duration_ms, 234000);
        assert_eq!(state.position_ms, 47382);
        assert_eq!(state.state, "playing");
    }

    #[test]
    fn parses_paused_track() {
        let raw = "Some Song\nSome Artist\nSome Album\n180000\n90.0\npaused\n";
        let state = parse_output(raw).expect("should parse");
        assert_eq!(state.state, "paused");
    }

    #[test]
    fn track_uri_gives_its_id() {
        assert_eq!(
            parse_track_id("spotify:track:4uLU6hMCjMI75M1A2tKUQC"),
            Some("4uLU6hMCjMI75M1A2tKUQC")
        );
    }

    #[test]
    fn non_track_uris_give_no_id() {
        assert_eq!(
            parse_track_id("spotify:episode:512ojhOuo1ktJprKbVcKyQ"),
            None
        );
        assert_eq!(parse_track_id("spotify:local:Artist:Album:Title:180"), None);
        assert_eq!(parse_track_id("spotify:track:"), None);
        assert_eq!(parse_track_id("spotify:track:abc/../me"), None);
        assert_eq!(parse_track_id(""), None);
    }

    #[test]
    fn artwork_from_spotify_cdn_hosts_is_allowed() {
        for url in [
            "https://i.scdn.co/image/ab67616d0000b273",
            "https://mosaic.scdn.co/640/ab67616d",
            "https://image-cdn-ak.spotifycdn.com/image/ab67616d",
        ] {
            assert!(is_allowed_artwork_url(url), "{url}");
        }
    }

    #[test]
    fn look_alike_or_insecure_artwork_urls_are_rejected() {
        for url in [
            "https://scdn.co.evil.com/image/x",
            "https://evilscdn.co/image/x",
            "https://i.scdn.co@evil.com/image/x",
            "https://evil.com/i.scdn.co/image/x",
            "http://i.scdn.co/image/x",
            "not a url",
        ] {
            assert!(!is_allowed_artwork_url(url), "{url}");
        }
    }

    #[test]
    fn found_and_missing_artwork_last_for_the_track() {
        let much_later = Instant::now() + Duration::from_secs(3600);
        assert_eq!(
            artwork_hit(Artwork::Found("data:x".to_string()), much_later),
            Some(Some("data:x".to_string()))
        );
        assert_eq!(artwork_hit(Artwork::Missing, much_later), Some(None));
    }

    #[test]
    fn transient_artwork_failures_retry_after_30_s() {
        let now = Instant::now();
        let art = Artwork::Transient {
            retry_after: now + ARTWORK_RETRY,
        };
        assert_eq!(artwork_hit(art.clone(), now), Some(None));
        assert_eq!(artwork_hit(art, now + ARTWORK_RETRY), None);
    }

    #[test]
    fn only_timeouts_rate_limits_and_server_errors_are_transient() {
        for status in [408, 429, 500, 503] {
            assert!(is_transient_status(status), "{status}");
        }
        for status in [200, 301, 403, 404] {
            assert!(!is_transient_status(status), "{status}");
        }
    }

    #[test]
    fn controls_run_fixed_verbs() {
        assert!(control_script(Control::PlayPause).contains(" to playpause\n"));
        assert!(control_script(Control::Next).contains(" to next track\n"));
        assert!(control_script(Control::Previous).contains(" to previous track\n"));
    }

    #[test]
    fn seek_formats_milliseconds_as_seconds() {
        for (ms, secs) in [(0, "0.000"), (999, "0.999"), (61_005, "61.005")] {
            let script = control_script(Control::Seek { position_ms: ms });
            assert!(
                script.contains(&format!("set player position to {secs}\n")),
                "{script}"
            );
        }
    }

    #[test]
    fn every_control_only_runs_when_spotify_is_running() {
        for control in [
            Control::PlayPause,
            Control::Next,
            Control::Previous,
            Control::Seek { position_ms: 5000 },
        ] {
            assert!(
                control_script(control).starts_with("if application \"Spotify\" is running then\n")
            );
        }
    }

    #[test]
    fn controls_deserialize_from_the_frontend_shape() {
        let parse = |json: &str| serde_json::from_str::<Control>(json).ok();
        assert_eq!(parse(r#"{"action":"playPause"}"#), Some(Control::PlayPause));
        assert_eq!(
            parse(r#"{"action":"seek","positionMs":1500}"#),
            Some(Control::Seek { position_ms: 1500 })
        );
        assert_eq!(parse(r#"{"action":"seek","positionMs":-1}"#), None);
        assert_eq!(parse(r#"{"action":"seek","positionMs":1.5}"#), None);
        assert_eq!(parse(r#"{"action":"seek","positionMs":"1; quit"}"#), None);
        assert_eq!(parse(r#"{"action":"quit"}"#), None);
    }

    #[test]
    fn empty_output_is_none() {
        assert!(parse_output("").is_none());
        assert!(parse_output("   \n  ").is_none());
    }
}
