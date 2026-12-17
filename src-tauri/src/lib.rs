mod bridge;
mod dock;
mod spotify;
mod spotify_web;

#[cfg(target_os = "macos")]
use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};

use std::sync::Mutex;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_positioner::{Position, WindowExt};
use tauri_plugin_store::StoreExt;
use tauri_plugin_window_state::StateFlags;

// Last known "Title · Artist" string; None when nothing is playing.
// Written by the poll thread, read by toggle_window for immediate tray updates.
struct NowPlayingText(Mutex<Option<String>>);

// Truncates to at most max_chars Unicode scalar values, appending "…" if cut.
// Uses chars(), not bytes, so CJK/multibyte titles are safe.
fn truncate_for_tray(s: &str, max_chars: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max_chars {
        s.to_string()
    } else {
        chars[..max_chars.saturating_sub(1)]
            .iter()
            .collect::<String>()
            + "…"
    }
}

// Sets or clears the menu-bar title beside the tray icon.
// Panel visible or nothing playing → clear (icon only).
// Panel hidden and track known → show truncated "Title · Artist".
fn apply_tray_title<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    full_text: Option<&str>,
    window_visible: bool,
) {
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    if window_visible || full_text.is_none() {
        // None is a no-op in tray-icon's macOS impl; empty string actually clears the title.
        let _ = tray.set_title(Some(""));
    } else if let Some(text) = full_text {
        let truncated = truncate_for_tray(text, 35);
        let _ = tray.set_title(Some(truncated));
    }
}

enum SpotifyStatus {
    Disconnected,
    Connecting,
    Connected,
}

// Menu items have fixed ids, so state is shown by retexting one item and adding/removing Disconnect.
struct SpotifyMenu<R: tauri::Runtime> {
    menu: Menu<R>,
    status: MenuItem<R>,
    disconnect: MenuItem<R>,
}

// Manual impl: derive would demand R: Clone, which runtimes don't implement.
impl<R: tauri::Runtime> Clone for SpotifyMenu<R> {
    fn clone(&self) -> Self {
        Self {
            menu: self.menu.clone(),
            status: self.status.clone(),
            disconnect: self.disconnect.clone(),
        }
    }
}

impl<R: tauri::Runtime> SpotifyMenu<R> {
    fn show(&self, status: SpotifyStatus) {
        let (text, enabled) = match status {
            SpotifyStatus::Disconnected => ("Connect Spotify…", true),
            // Disabled so a second click can't try to bind the port again.
            SpotifyStatus::Connecting => ("Connecting…", false),
            SpotifyStatus::Connected => ("Spotify: Connected", false),
        };
        let _ = self.status.set_text(text);
        let _ = self.status.set_enabled(enabled);
        let _ = self.menu.remove(&self.disconnect);
        if matches!(status, SpotifyStatus::Connected) {
            let index = self
                .menu
                .items()
                .ok()
                .and_then(|items| items.iter().position(|i| i.id() == self.status.id()));
            if let Some(index) = index {
                let _ = self.menu.insert(&self.disconnect, index + 1);
            }
        }
    }
}

fn start_spotify_login<R: tauri::Runtime>(spotify_menu: SpotifyMenu<R>) {
    spotify_menu.show(SpotifyStatus::Connecting);
    std::thread::spawn(move || {
        let result = spotify_web::login();
        #[cfg(debug_assertions)]
        if let Err(reason) = result {
            eprintln!("Spotify login failed: {reason}");
        }
        spotify_menu.show(if result.is_ok() {
            SpotifyStatus::Connected
        } else {
            SpotifyStatus::Disconnected
        });
    });
}

fn disconnect_spotify<R: tauri::Runtime>(spotify_menu: &SpotifyMenu<R>) {
    let result = spotify_web::disconnect();
    #[cfg(debug_assertions)]
    if let Err(reason) = result {
        eprintln!("Spotify disconnect failed: {reason}");
    }
    if result.is_ok() {
        spotify_menu.show(SpotifyStatus::Disconnected);
    }
}

// Swaps in the Web API duration; AppleScript's is trimmed when Crossfade/Automix is on.
fn apply_canonical_duration<R: tauri::Runtime>(
    state: &mut spotify::SpotifyState,
    spotify_menu: Option<&SpotifyMenu<R>>,
) {
    let Some(track_id) = state.track_id.as_deref() else {
        return;
    };
    match spotify_web::canonical_duration(track_id) {
        spotify_web::TrackDuration::Known(ms) => state.duration_ms = ms,
        spotify_web::TrackDuration::Revoked => {
            if let Some(m) = spotify_menu {
                m.show(SpotifyStatus::Disconnected);
            }
        }
        spotify_web::TrackDuration::Unknown => {}
    }
}

#[cfg(target_os = "macos")]
fn start_poll<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    now_playing_item: MenuItem<R>,
    spotify_menu: Option<SpotifyMenu<R>>,
) {
    std::thread::spawn(move || loop {
        let mut state = spotify::fetch_playback();
        // Before the emit, so the first lookup for a new track already sees the real duration.
        if let Some(s) = state.as_mut() {
            apply_canonical_duration(s, spotify_menu.as_ref());
        }

        // Guard against empty track (Spotify running but no track loaded → stray " · ").
        let full_text: Option<String> = state
            .as_ref()
            .filter(|s| !s.track.is_empty())
            .map(|s| format!("{} · {}", s.track, s.artist));

        // Update the dropdown display item (always shows full text).
        let _ = now_playing_item.set_text(full_text.as_deref().unwrap_or("—"));

        // Cache for toggle_window's immediate update.
        if let Ok(mut guard) = app.state::<NowPlayingText>().0.lock() {
            *guard = full_text.clone();
        }

        // Set or clear the menu-bar title based on current window visibility.
        let window_visible = app
            .get_webview_window("main")
            .map(|w| w.is_visible().unwrap_or(false))
            .unwrap_or(false);
        apply_tray_title(&app, full_text.as_deref(), window_visible);

        app.emit("playback", state).ok();
        std::thread::sleep(std::time::Duration::from_secs(1));
    });
}

// Per-song tray items. The frontend owns the cache and lyrics, so it decides their state.
struct SongMenu {
    toggle: MenuItem<tauri::Wry>,
    retranslate: MenuItem<tauri::Wry>,
}

#[tauri::command]
fn set_song_menu(
    menu: tauri::State<SongMenu>,
    overridden: bool,
    toggle_enabled: bool,
    retranslate_enabled: bool,
) {
    let label = if overridden {
        "Show lyrics for this song"
    } else {
        "No lyrics for this song"
    };
    let _ = menu.toggle.set_text(label);
    let _ = menu.toggle.set_enabled(toggle_enabled);
    let _ = menu.retranslate.set_enabled(retranslate_enabled);
}

// "Open Spotify" on the panel's Nothing playing screen. `open -b` needs no Automation
// permission; waited on in a thread so the command returns at once and leaves no zombie.
#[tauri::command]
fn open_spotify() {
    std::thread::spawn(|| {
        let _ = std::process::Command::new("open")
            .args(["-b", "com.spotify.client"])
            .status();
    });
}

// Play/pause, next, previous, seek. Off the main thread: osascript takes ~100 ms, and the
// frontend awaits the result to know when a poll can be trusted again.
#[tauri::command]
async fn control_spotify(control: spotify::Control) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || spotify::run_control(control))
        .await
        .map_err(|e| e.to_string())?
}

// Esc in the panel. Through Rust so the tray title updates as for any other hide.
#[tauri::command]
fn hide_panel(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        hide_window(&app, &window);
    }
}

// Called once the panel has restored its dock; reopens it if it was open at quit.
#[tauri::command]
fn panel_ready(app: tauri::AppHandle) {
    let was_visible = app
        .store("settings.json")
        .ok()
        .and_then(|s| s.get("panelVisible"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if let (true, Some(window)) = (was_visible, app.get_webview_window("main")) {
        show_window(&app, &window);
    }
}

// ⌃⌥⌘L and ⌃⌥⌘R. Shown beside the tray items too; the menu's own accelerators only act while
// the menu is open.
const SHOW_HIDE_KEYS: &str = "Ctrl+Alt+Cmd+L";
const RETRANSLATE_KEYS: &str = "Ctrl+Alt+Cmd+R";
const SHORTCUT_MODS: Modifiers = Modifiers::CONTROL
    .union(Modifiers::ALT)
    .union(Modifiers::SUPER);

// Each one on its own and never fatal: a combo that can't be registered leaves the tray
// item working. macOS usually accepts a combo another app also holds, so a clash may go
// unnoticed; the key then goes to whichever app macOS picks.
fn register_shortcuts<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    for code in [Code::KeyL, Code::KeyR] {
        let result = app
            .global_shortcut()
            .register(Shortcut::new(Some(SHORTCUT_MODS), code));
        #[cfg(debug_assertions)]
        if let Err(reason) = result {
            eprintln!("Shortcut {code:?} not registered: {reason}");
        }
        #[cfg(not(debug_assertions))]
        let _ = result;
    }
}

fn on_shortcut<R: tauri::Runtime>(app: &tauri::AppHandle<R>, shortcut: &Shortcut) {
    if shortcut.matches(SHORTCUT_MODS, Code::KeyL) {
        toggle_window(app);
    } else if shortcut.matches(SHORTCUT_MODS, Code::KeyR) {
        app.emit("retranslate-song", ()).ok();
    }
}

// The messages bridgeMessages (src/core/bridge.ts) says a hub needs to catch up.
#[tauri::command]
fn bridge_publish(bridge: tauri::State<bridge::Bridge>, messages: Vec<serde_json::Value>) {
    bridge.publish(messages);
}

// False if it can't: another Lyra has the socket, say.
fn start_bridge(app: &tauri::AppHandle) -> bool {
    let commands = app.clone();
    let result = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())
        .and_then(|folder| {
            app.state::<bridge::Bridge>()
                .start(&folder.join("bridge.sock"), move |command| {
                    run_bridge_command(&commands, command)
                })
                .map_err(|e| e.to_string())
        });
    #[cfg(debug_assertions)]
    if let Err(reason) = &result {
        eprintln!("Notch bridge not started: {reason}");
    }
    result.is_ok()
}

// Playback goes through the core, like the panel's own buttons, so the position moves at once.
fn run_bridge_command(app: &tauri::AppHandle, command: bridge::Command) {
    use bridge::Command;
    use spotify::Control;
    let control = match command {
        Command::PlayPause => Control::PlayPause,
        Command::Next => Control::Next,
        Command::Previous => Control::Previous,
        Command::Seek { position_ms } => Control::Seek { position_ms },
        Command::Retranslate => {
            app.emit("retranslate-song", ()).ok();
            return;
        }
        Command::ShowPanel => return set_panel_visible(app, true),
        Command::HidePanel => return set_panel_visible(app, false),
    };
    app.emit("bridge-control", control).ok();
}

fn set_panel_visible(app: &tauri::AppHandle, visible: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("main") else {
            return;
        };
        if visible {
            show_window(&handle, &window);
        } else if window.is_visible().unwrap_or(false) {
            hide_window(&handle, &window);
        }
    });
}

fn publish_panel<R: tauri::Runtime>(app: &tauri::AppHandle<R>, visible: bool) {
    app.state::<bridge::Bridge>()
        .publish(vec![serde_json::json!({
            "v": 1, "type": "panel", "visible": visible
        })]);
}

// Single source of truth for window bounds (logical pixels). Matches tauri.conf.json.
const MAX_WIDTH: u32 = 360;
const MAX_HEIGHT: u32 = 560;
const MIN_WIDTH: u32 = 280;
const MIN_HEIGHT: u32 = 320;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    // Pressed only: a key-up would toggle the panel straight back.
                    if event.state == ShortcutState::Pressed {
                        on_shortcut(app, shortcut);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_positioner::init())
        // Not VISIBLE: panel_ready shows the panel once it has docked again, so a docked panel
        // open at quit doesn't first appear at its clamped launch size.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
                .build(),
        )
        .plugin(
            tauri_plugin_sql::Builder::new()
                .add_migrations(
                    "sqlite:lyrics.db",
                    vec![tauri_plugin_sql::Migration {
                        version: 1,
                        description: "create_cached_lyrics",
                        sql: "CREATE TABLE IF NOT EXISTS cached_lyrics \
                              (key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)",
                        kind: tauri_plugin_sql::MigrationKind::Up,
                    },
                    tauri_plugin_sql::Migration {
                        version: 2,
                        description: "create_lookup_log",
                        sql: "CREATE TABLE IF NOT EXISTS lookup_log \
                              (id INTEGER PRIMARY KEY, ts INTEGER, track TEXT, artist TEXT, \
                              album TEXT, duration_ms INTEGER, outcome TEXT, reason TEXT, \
                              detail TEXT)",
                        kind: tauri_plugin_sql::MigrationKind::Up,
                    },
                    // In a file so the frontend tests run the same SQL.
                    tauri_plugin_sql::Migration {
                        version: 3,
                        description: "cache_last_used",
                        sql: include_str!("../migrations/003_cache_last_used.sql"),
                        kind: tauri_plugin_sql::MigrationKind::Up,
                    }],
                )
                .build(),
        )
        .setup(|app| {
            app.manage(NowPlayingText(Mutex::new(None)));
            app.manage(bridge::Bridge::new());
            // Hidden until panel_ready.
            publish_panel(app.handle(), false);

            // Enable launch-at-login once; skip if already registered to avoid rewriting the plist.
            let launcher = app.autolaunch();
            if !launcher.is_enabled().unwrap_or(false) {
                let _ = launcher.enable();
            }

            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Read saved theme to set the initial checkmark state.
            let saved_theme = app
                .store("settings.json")
                .ok()
                .and_then(|s| s.get("theme"))
                .and_then(|v| v.as_str().map(String::from))
                .unwrap_or_else(|| "minimal".to_string());
            let is_immersive = saved_theme == "immersive";

            let theme_minimal = CheckMenuItem::with_id(
                app, "theme_minimal", "Minimal", true, !is_immersive, None::<&str>,
            )?;
            let theme_immersive = CheckMenuItem::with_id(
                app, "theme_immersive", "Immersive", true, is_immersive, None::<&str>,
            )?;
            let theme_menu = Submenu::with_items(
                app, "Theme", true, &[&theme_minimal, &theme_immersive],
            )?;

            let bridge_on = app
                .store("settings.json")
                .ok()
                .and_then(|s| s.get("bridgeEnabled"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true)
                && start_bridge(app.handle());
            let bridge_item = CheckMenuItem::with_id(
                app, "notch_bridge", "Notch bridge", true, bridge_on, None::<&str>,
            )?;

            // Disabled display item at the top of the dropdown; text updated by the poll.
            let now_playing =
                MenuItem::with_id(app, "now_playing", "—", false, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            // Disabled until the frontend reports a song it can act on.
            let song_toggle = MenuItem::with_id(
                app,
                "song_lyrics_toggle",
                "No lyrics for this song",
                false,
                None::<&str>,
            )?;
            let song_retranslate = MenuItem::with_id(
                app,
                "song_retranslate",
                "Re-translate this song",
                false,
                Some(RETRANSLATE_KEYS),
            )?;
            app.manage(SongMenu {
                toggle: song_toggle.clone(),
                retranslate: song_retranslate.clone(),
            });
            let song_separator = PredefinedMenuItem::separator(app)?;
            let show_hide =
                MenuItem::with_id(app, "show_hide", "Show/Hide", true, Some(SHOW_HIDE_KEYS))?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &now_playing,
                    &separator,
                    &song_toggle,
                    &song_retranslate,
                    &song_separator,
                    &show_hide,
                    &theme_menu,
                    &bridge_item,
                    &quit,
                ],
            )?;

            // Without a build-time Client ID the app behaves exactly as before Phase 8.
            let spotify_menu = if spotify_web::CLIENT_ID.is_some() {
                let spotify_menu = SpotifyMenu {
                    menu: menu.clone(),
                    status: MenuItem::with_id(
                        app,
                        "spotify_connect",
                        "Connect Spotify…",
                        true,
                        None::<&str>,
                    )?,
                    disconnect: MenuItem::with_id(
                        app,
                        "spotify_disconnect",
                        "Disconnect",
                        true,
                        None::<&str>,
                    )?,
                };
                // Before Quit, which is the last item.
                let quit_index = menu.items()?.len() - 1;
                menu.insert_items(
                    &[&PredefinedMenuItem::separator(app)?, &spotify_menu.status],
                    quit_index,
                )?;
                spotify_menu.show(if spotify_web::restore_connection() {
                    SpotifyStatus::Connected
                } else {
                    SpotifyStatus::Disconnected
                });
                Some(spotify_menu)
            } else {
                None
            };

            #[cfg(target_os = "macos")]
            let poll_spotify_menu = spotify_menu.clone();

            // Clone items into the closure — Arc clones share the live menu item state.
            let minimal_ref = theme_minimal.clone();
            let immersive_ref = theme_immersive.clone();

            TrayIconBuilder::with_id("main")
                .icon_templated(circle_icon(22))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show_hide" => toggle_window(app),
                    "theme_minimal" => {
                        let _ = minimal_ref.set_checked(true);
                        let _ = immersive_ref.set_checked(false);
                        app.emit("set-theme", "minimal").ok();
                    }
                    "theme_immersive" => {
                        let _ = minimal_ref.set_checked(false);
                        let _ = immersive_ref.set_checked(true);
                        app.emit("set-theme", "immersive").ok();
                    }
                    "notch_bridge" => {
                        let bridge = app.state::<bridge::Bridge>();
                        let turn_on = !bridge.is_running();
                        if turn_on {
                            start_bridge(app);
                        } else {
                            bridge.stop();
                        }
                        if let Ok(store) = app.store("settings.json") {
                            store.set("bridgeEnabled", turn_on);
                        }
                        // The click already flipped the checkmark; show what really happened.
                        let _ = bridge_item.set_checked(bridge.is_running());
                    }
                    "spotify_connect" => {
                        if let Some(m) = &spotify_menu {
                            start_spotify_login(m.clone());
                        }
                    }
                    "spotify_disconnect" => {
                        if let Some(m) = &spotify_menu {
                            disconnect_spotify(m);
                        }
                    }
                    "song_lyrics_toggle" => {
                        app.emit("toggle-song-lyrics", ()).ok();
                    }
                    "song_retranslate" => {
                        app.emit("retranslate-song", ()).ok();
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // Required so positioner knows where the tray icon lives (for TrayCenter).
                    tauri_plugin_positioner::on_tray_event(tray.app_handle(), &event);
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_window(tray.app_handle());
                    }
                })
                .build(app)?;

            #[cfg(target_os = "macos")]
            if let Some(win) = app.get_webview_window("main") {
                apply_vibrancy(&win, NSVisualEffectMaterial::HudWindow, None, None)
                    .expect("failed to apply vibrancy");
                dock::round_corners(&win, None);
                let w = win.clone();
                win.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(position) => {
                        dock::on_moved_or_resized(&w, Some(*position))
                    }
                    tauri::WindowEvent::Resized(_) => dock::on_moved_or_resized(&w, None),
                    _ => {}
                });
            }

            // Clamp the window-state-restored size to [min, max] in logical pixels.
            // macOS can double the saved size across relaunches (physical/logical confusion);
            // one clamped cycle corrects the on-disk value on next close.
            if let Some(win) = app.get_webview_window("main") {
                if let (Ok(size), Ok(sf)) = (win.inner_size(), win.scale_factor()) {
                    let lw = (size.width as f64 / sf).round() as u32;
                    let lh = (size.height as f64 / sf).round() as u32;
                    let cw = lw.clamp(MIN_WIDTH, MAX_WIDTH);
                    let ch = lh.clamp(MIN_HEIGHT, MAX_HEIGHT);
                    if cw != lw || ch != lh {
                        let _ = win.set_size(tauri::LogicalSize::new(cw, ch));
                    }
                }
            }

            register_shortcuts(app.handle());

            #[cfg(target_os = "macos")]
            start_poll(
                app.handle().clone(),
                now_playing.clone(),
                poll_spotify_menu,
            );

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_song_menu,
            open_spotify,
            control_spotify,
            hide_panel,
            panel_ready,
            bridge_publish,
            dock::set_panel_frame
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn circle_icon(size: u32) -> tauri::image::Image<'static> {
    let cx = (size as f32 - 1.0) / 2.0;
    let cy = (size as f32 - 1.0) / 2.0;
    let r = size as f32 / 2.0 - 2.5;
    let mut rgba = Vec::with_capacity((size * size * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - cx;
            let dy = y as f32 - cy;
            let alpha = if dx * dx + dy * dy <= r * r { 255 } else { 0 };
            rgba.extend_from_slice(&[0, 0, 0, alpha]);
        }
    }
    tauri::image::Image::new_owned(rgba, size, size)
}

fn toggle_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        hide_window(app, &window);
    } else {
        show_window(app, &window);
    }
}

fn show_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>, window: &tauri::WebviewWindow<R>) {
    // On first-ever launch there is no saved state file, so snap near the tray.
    // On subsequent launches window-state has already restored the saved position
    // during setup — do NOT override it here.
    let has_saved_position = app
        .path()
        .app_data_dir()
        .map(|d| d.join(".window-state.json").exists())
        .unwrap_or(true);
    if !has_saved_position {
        let _ = window.move_window(Position::TrayCenter);
    }
    // Undoes hide_window's app.hide(); otherwise the window can't come back.
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = window.show();
    let _ = window.set_focus();
    refresh_tray_title(app, true);
    remember_visible(app, true);
    publish_panel(app, true);
    // The panel re-docks: a display or the Dock may have changed while it was hidden.
    app.emit("panel-shown", ()).ok();
}

// Hiding the app as well hands focus back to the app you were in. An accessory app left
// active with no window keeps it, and your next keystrokes go nowhere.
fn hide_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>, window: &tauri::WebviewWindow<R>) {
    let _ = window.hide();
    #[cfg(target_os = "macos")]
    let _ = app.hide();
    refresh_tray_title(app, false);
    remember_visible(app, false);
    publish_panel(app, false);
}

// For panel_ready at the next launch; window-state no longer restores visibility.
fn remember_visible<R: tauri::Runtime>(app: &tauri::AppHandle<R>, visible: bool) {
    if let Ok(store) = app.store("settings.json") {
        store.set("panelVisible", visible);
    }
}

// Immediate tray update — don't wait up to 1s for the next poll tick.
fn refresh_tray_title<R: tauri::Runtime>(app: &tauri::AppHandle<R>, window_visible: bool) {
    let full_text = app
        .state::<NowPlayingText>()
        .0
        .lock()
        .ok()
        .and_then(|g| g.clone());
    apply_tray_title(app, full_text.as_deref(), window_visible);
}

#[cfg(test)]
mod tests {
    use super::truncate_for_tray;

    #[test]
    fn short_string_unchanged() {
        assert_eq!(truncate_for_tray("Hello · World", 35), "Hello · World");
    }

    #[test]
    fn exactly_at_limit_unchanged() {
        let s = "a".repeat(35);
        assert_eq!(truncate_for_tray(&s, 35), s);
    }

    #[test]
    fn long_ascii_truncated() {
        let s = "a".repeat(36);
        let result = truncate_for_tray(&s, 35);
        assert_eq!(result.chars().count(), 35);
        assert!(result.ends_with('…'));
    }

    #[test]
    fn cjk_truncated_safely() {
        // Each CJK char is 3 bytes — byte slicing would panic; char slicing is safe.
        // String is 40 chars, so truncation must fire.
        let s = "夜に駆ける · YOASOBI · これは非常に長いタイトルです！！！！！";
        assert!(s.chars().count() > 35, "test string must exceed limit");
        let result = truncate_for_tray(s, 35);
        assert!(result.chars().count() <= 35);
        assert!(result.ends_with('…'));
    }

    #[test]
    fn empty_string_unchanged() {
        assert_eq!(truncate_for_tray("", 35), "");
    }
}
