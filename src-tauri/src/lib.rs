mod settings;

use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value as Json;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
#[cfg(not(debug_assertions))]
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_sql::{Migration, MigrationKind};

use settings::{Patch, Settings};

/// Flag we pass to ourselves in the autostart registration. When Windows/macOS
/// launches Dash at login it runs `Dash --hidden`, so we can stay in the tray
/// instead of popping the main window in the user's face.
const AUTOSTART_FLAG: &str = "--hidden";

/// Holds the version that ran last. Not in settings.json: writing that file at
/// startup would stop `adopt_settings` carrying the 0.4.x settings over.
const LAST_RUN_FILE: &str = "last-run";

const QUICK_LABEL: &str = "quick";
const MAIN_LABEL: &str = "main";

/// Where a newer version is downloaded. Fixed here: the UI never names a URL.
const DOWNLOAD_PAGE: &str = "https://github.com/gaggi32/dash/releases/latest";
/// The update check reads this (no token, so the repo has to be public).
const LATEST_RELEASE: &str = "https://api.github.com/repos/gaggi32/dash/releases/latest";
/// The recent releases, newest first: read only when a newer one is out, for
/// the notes of every version the update brings.
const RELEASE_LIST: &str = "https://api.github.com/repos/gaggi32/dash/releases?per_page=20";

/// One HTTP client for the process; used only by the update check.
struct Http(reqwest::Client);

/// Shared flag for the fullscreen-topmost watchdog (see [`spawn_topmost_watch`]).
struct TopmostWatch(Arc<AtomicBool>);

/// The preferences as last saved (see `settings.rs`). The lock is held across
/// each read-change-write, so two windows saving at once cannot interleave.
struct Prefs(Mutex<Settings>);

/// Where the quick-add panel is in opening and closing. The page animates both: it is
/// shown with nothing drawn, and hidden only once the page has played its exit
/// and painted an empty frame, so the next show never starts from an old one.
#[derive(Default)]
struct PopState {
    /// Meant to be open. False while the exit still plays.
    open: AtomicBool,
    /// Counts opens and closes, so a late answer to an old close does nothing.
    gen: AtomicU64,
    opened_at: Mutex<Option<Instant>>,
}

/// Longest the page may take to play its exit before the window is hidden
/// anyway.
const CLOSE_GRACE: Duration = Duration::from_millis(600);

/// How long after opening a lost focus doesn't count as a click elsewhere.
/// Windows can take the focus back for a moment as the window appears.
const BLUR_GRACE: Duration = Duration::from_millis(400);

/// While true, losing focus doesn't hide the quick-add window. The native file
/// picker takes focus from it, and without this the window would vanish (taking
/// the half-written task with it) the moment the picker opened.
struct HoldQuick(Arc<AtomicBool>);

/// Connection string for this account's private database. Resolved by
/// tauri-plugin-sql against the per-user app data dir.
const LOCAL_DB_URL: &str = "sqlite:dash.db";

/// Marker file in the app config dir. Its mere presence means "this account is
/// linked to the shared database" — cheaper than taking on a JSON dependency
/// just to persist one boolean.
const LINK_MARKER: &str = "linked";

/// Directory holding the shared database, on platforms with a location every
/// local account can write to without elevation. `None` means account linking
/// is unavailable and the Settings toggle stays hidden.
fn shared_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        // %PUBLIC% is C:\Users\Public, which grants Modify to every local
        // account by default — no installer ACL work, no elevation prompt.
        std::env::var_os("PUBLIC").map(|p| PathBuf::from(p).join("Dash"))
    }
    #[cfg(target_os = "macos")]
    {
        Some(PathBuf::from("/Users/Shared/Dash"))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        None
    }
}

fn shared_db_url() -> Option<String> {
    shared_dir().map(|d| format!("sqlite:{}", d.join("dash.db").display()))
}

fn marker_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|d| d.join(LINK_MARKER))
        .map_err(|e| e.to_string())
}

fn linked(app: &AppHandle) -> bool {
    marker_path(app).map(|p| p.exists()).unwrap_or(false)
}

// ---- Windows ---------------------------------------------------------------
//
// Both windows are built here rather than declared in tauri.conf.json, so each
// gets a navigation guard: the webviews can only ever show the app's own pages,
// and window.open / target=_blank open nothing.

/// WebView2 options for every window, the same for all of them: they share one
/// WebView2 environment, which refuses windows asking for different options.
/// wry's defaults, plus WebView2's occlusion throttling turned off: a panel
/// shown over the main window was taken for covered and froze on the first
/// frame of its entrance. Hidden windows are still throttled. Unused off
/// Windows.
const BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows";

/// The app's own pages only. In dev that is the Vite server; in a build it is
/// Tauri's asset protocol (tauri://localhost on macOS, http(s)://tauri.localhost
/// on Windows).
fn is_app_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("localhost") => cfg!(debug_assertions) && url.port() == Some(1420),
            _ => false,
        },
        _ => false,
    }
}

fn build_main(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
        .title("Dash")
        .inner_size(900.0, 640.0)
        .min_inner_size(640.0, 360.0)
        .resizable(true)
        .center()
        .visible(false)
        // Lets the notes panel take HTML5 file drops instead of the OS handler.
        .disable_drag_drop_handler()
        .additional_browser_args(BROWSER_ARGS)
        .on_navigation(|url| is_app_url(url))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
}

fn build_quick(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, QUICK_LABEL, WebviewUrl::App("quick.html".into()))
        .title("Quick Add")
        .inner_size(QUICK_SIZE.0, QUICK_SIZE.1)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .visible(false)
        .shadow(false)
        .disable_drag_drop_handler()
        .additional_browser_args(BROWSER_ARGS)
        .on_navigation(|url| is_app_url(url))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
}

/// What `quick-focus` tells the quick-add window as it is shown.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QuickFocus {
    keep_draft: bool,
}

/// The quick-add window's size with nothing unfolded, in logical pixels. The
/// page makes it as tall as its card (`useCardFit`).
const QUICK_SIZE: (f64, f64) = (460.0, 130.0);

/// Centre the quick-add window as if nothing were unfolded, so its top edge is
/// in the same place whether or not a kept draft has its notes open.
fn place_quick(win: &WebviewWindow) {
    let Ok(Some(monitor)) = win.current_monitor() else {
        let _ = win.center();
        return;
    };
    let scale = monitor.scale_factor();
    let (at, size) = (monitor.position(), monitor.size());
    let x = at.x + (f64::from(size.width) - QUICK_SIZE.0 * scale) as i32 / 2;
    let y = at.y + (f64::from(size.height) - QUICK_SIZE.1 * scale) as i32 / 2;
    let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
}

/// Toggle the borderless quick-add window. Up but behind something else (its
/// own file picker, say), it only comes forward, so a draft is left alone.
fn toggle_quick(app: &AppHandle) {
    let Some(win) = app.get_webview_window(QUICK_LABEL) else {
        return;
    };
    let state = app.state::<PopState>();
    if state.open.load(Ordering::SeqCst) {
        if win.is_focused().unwrap_or(false) {
            close_quick(app);
        } else {
            let _ = win.set_focus();
        }
        return;
    }
    state.gen.fetch_add(1, Ordering::SeqCst);
    state.open.store(true, Ordering::SeqCst);
    *state.opened_at.lock().expect("opened_at mutex poisoned") = Some(Instant::now());
    place_quick(&win);
    let _ = win.show();
    let _ = win.set_focus();
    // Tell the frontend to focus the text input, and whether an unsent
    // draft stays (otherwise it starts empty).
    let keep_draft = app
        .try_state::<Prefs>()
        .map(|p| p.0.lock().expect("settings mutex poisoned").keep_quick_draft)
        .unwrap_or(true);
    let _ = win.emit("quick-focus", QuickFocus { keep_draft });
}

/// Ask the page to play its exit; [`finish_close`] then hides the window.
fn close_quick(app: &AppHandle) {
    let state = app.state::<PopState>();
    if !state.open.swap(false, Ordering::SeqCst) {
        return;
    }
    let gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let Some(win) = app.get_webview_window(QUICK_LABEL) else {
        return;
    };
    let _ = win.emit("quick-hide", gen);
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(CLOSE_GRACE);
        finish_close(&app, gen);
    });
}

/// Hide the window, unless it was opened again since close `gen`.
fn finish_close(app: &AppHandle, gen: u64) {
    let state = app.state::<PopState>();
    if state.gen.load(Ordering::SeqCst) == gen && !state.open.load(Ordering::SeqCst) {
        if let Some(win) = app.get_webview_window(QUICK_LABEL) {
            let _ = win.hide();
        }
    }
}

/// Show and focus the full window (it exists but starts hidden).
fn show_main(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_LABEL) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

// ---- Attachments -----------------------------------------------------------
//
// Files attached to a task's notes are copied into the app's own storage rather
// than referenced by path, so they survive the original being moved or deleted
// and are reachable from every linked account. Layout: `<root>/<id>/<name>`,
// where the id is unique and the name is kept so the default app opens a file
// that still looks like what the user attached.

const ATTACHMENTS_DIR: &str = "attachments";

fn private_attachments_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join(ATTACHMENTS_DIR))
        .map_err(|e| e.to_string())
}

fn shared_attachments_dir() -> Option<PathBuf> {
    shared_dir().map(|d| d.join(ATTACHMENTS_DIR))
}

/// Where new attachments go: beside the shared database while linked.
fn attachments_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if linked(app) {
        if let Some(dir) = shared_attachments_dir() {
            return Ok(dir);
        }
    }
    private_attachments_dir(app)
}

/// Every place an attachment might live, current location first, so a file
/// saved before linking (or after unlinking) is still found.
fn attachment_roots(app: &AppHandle) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(d) = attachments_dir(app) {
        roots.push(d);
    }
    if let Ok(d) = private_attachments_dir(app) {
        roots.push(d);
    }
    if let Some(d) = shared_attachments_dir() {
        roots.push(d);
    }
    roots.dedup();
    roots
}

/// Strips anything a file name can't carry on Windows (and path separators on
/// every platform), so a hostile or odd name can never escape its folder.
fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let cleaned: String = cleaned.trim().trim_matches('.').chars().take(120).collect();
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    }
}

fn valid_attachment_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_digit() || c == '-')
}

/// Decodes the `%XX` escapes the frontend uses to smuggle a UTF-8 file name
/// through an ASCII-only header.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

static ATTACHMENT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Stores one file. The bytes arrive as the raw request body (no base64 round
/// trip) and the URL-encoded name in the `x-name` header. Returns `(id, name, size)`.
#[tauri::command]
fn save_attachment(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(String, String, u64), String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("Expected the file contents as a raw body.".to_string());
    };
    let raw_name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode)
        .unwrap_or_default();
    let name = sanitize_file_name(&raw_name);

    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let id = format!("{millis}-{}", ATTACHMENT_SEQ.fetch_add(1, Ordering::Relaxed));

    let dir = attachments_dir(&app)?.join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    std::fs::write(dir.join(&name), data).map_err(|e| format!("Couldn't save the file: {e}"))?;
    Ok((id, name, data.len() as u64))
}

fn find_attachment(app: &AppHandle, id: &str, name: &str) -> Result<PathBuf, String> {
    if !valid_attachment_id(id) {
        return Err("Invalid attachment id.".to_string());
    }
    let name = sanitize_file_name(name);
    attachment_roots(app)
        .into_iter()
        .map(|r| r.join(id).join(&name))
        .find(|p| p.is_file())
        .ok_or_else(|| "That file is no longer available.".to_string())
}

/// Opens an attachment with the system's default application.
#[tauri::command]
fn open_attachment(app: AppHandle, id: String, name: String) -> Result<(), String> {
    let path = find_attachment(&app, &id, &name)?;

    #[cfg(target_os = "windows")]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");

    cmd.arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Couldn't open the file: {e}"))
}

/// Removes a stored attachment. Missing files are fine: the goal is "gone".
/// While not linked, only this account's own copy goes: the one beside the
/// shared database belongs to the accounts still sharing, under the same id.
#[tauri::command]
fn delete_attachment(app: AppHandle, id: String) -> Result<(), String> {
    if !valid_attachment_id(&id) {
        return Err("Invalid attachment id.".to_string());
    }
    let roots = if linked(&app) {
        attachment_roots(&app)
    } else {
        vec![private_attachments_dir(&app)?]
    };
    for root in roots {
        let dir = root.join(&id);
        if dir.is_dir() {
            std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Copies this account's attachments into the shared folder when linking, to go
/// with the tasks the frontend merges in. Existing ids are left alone.
fn merge_attachments_into_shared(app: &AppHandle) -> Result<(), String> {
    let (Ok(from), Some(to)) = (private_attachments_dir(app), shared_attachments_dir()) else {
        return Ok(());
    };
    let Ok(entries) = std::fs::read_dir(&from) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let target = to.join(entry.file_name());
        if target.exists() || !entry.path().is_dir() {
            continue;
        }
        std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        for file in std::fs::read_dir(entry.path()).map_err(|e| e.to_string())?.flatten() {
            if file.path().is_file() {
                std::fs::copy(file.path(), target.join(file.file_name()))
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// Copies one attachment's files from one root to another. A file already
/// there in full is left alone, and one cut short by a crash is copied again:
/// each is written beside its place and renamed into it. Links are skipped, as
/// any account can write to the shared folder.
fn copy_attachment(from: &Path, to: &Path, id: &str) -> std::io::Result<()> {
    let source = from.join(id);
    if !std::fs::symlink_metadata(&source).is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    let target = to.join(id);
    std::fs::create_dir_all(&target)?;
    for entry in std::fs::read_dir(&source)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let name = entry.file_name();
        let dest = target.join(&name);
        let size = entry.metadata()?.len();
        if std::fs::metadata(&dest).is_ok_and(|m| m.is_file() && m.len() == size) {
            continue;
        }
        let part = target.join(format!(".{}.part", name.to_string_lossy()));
        std::fs::copy(entry.path(), &part)?;
        std::fs::rename(&part, &dest)?;
    }
    Ok(())
}

/// Copies these attachments from beside the shared database into this
/// account's own storage, for the tasks the frontend copies after them.
#[tauri::command(async)]
fn copy_shared_attachments(app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    let Some(from) = shared_attachments_dir() else {
        return Ok(());
    };
    let to = private_attachments_dir(&app)?;
    for id in ids.iter().filter(|id| valid_attachment_id(id)) {
        copy_attachment(&from, &to, id).map_err(|e| format!("Couldn't copy a file: {e}"))?;
    }
    Ok(())
}

/// Keep the quick window open while a native dialog (the file picker) has focus.
#[tauri::command]
fn hold_quick(app: AppHandle, hold: bool) {
    app.state::<HoldQuick>().0.store(hold, Ordering::Relaxed);
}

// ---- IPC commands callable from the frontend -------------------------------

#[tauri::command]
fn hide_quick(app: AppHandle) {
    close_quick(&app);
}

/// The page has played its exit for close `gen` and drawn an empty frame.
#[tauri::command]
fn quick_closed(app: AppHandle, gen: u64) {
    finish_close(&app, gen);
}

/// For a page that loads after the hotkey has already opened it.
#[tauri::command]
fn quick_is_open(state: tauri::State<'_, PopState>) -> bool {
    state.open.load(Ordering::SeqCst)
}

#[tauri::command]
fn open_main(app: AppHandle) {
    show_main(&app);
}

/// Connection string the frontend should open: the shared database when this
/// account is linked, otherwise its own private one.
#[tauri::command]
fn db_url(app: AppHandle) -> String {
    if linked(&app) {
        shared_db_url().unwrap_or_else(|| LOCAL_DB_URL.to_string())
    } else {
        LOCAL_DB_URL.to_string()
    }
}

/// This account's private database, regardless of link state. The frontend
/// opens it alongside the shared one to merge existing tasks in on first link.
#[tauri::command]
fn private_db_url() -> String {
    LOCAL_DB_URL.to_string()
}

/// Connection string of the shared database, if there is one. Opening one that
/// isn't there would create it.
#[tauri::command]
fn shared_list_url() -> Option<String> {
    shared_dir()
        .filter(|d| d.join("dash.db").is_file())
        .and_then(|_| shared_db_url())
}

/// Whether this platform has a shared location at all.
#[tauri::command]
fn sharing_supported() -> bool {
    shared_db_url().is_some()
}

#[tauri::command]
fn is_linked(app: AppHandle) -> bool {
    linked(&app)
}

/// Link or unlink this account, returning the connection string to use next.
/// The shared directory is created here rather than at startup so accounts that
/// never opt in leave nothing behind in the public folder.
#[tauri::command]
fn set_linked(app: AppHandle, enabled: bool) -> Result<String, String> {
    let marker = marker_path(&app)?;

    if enabled {
        let dir = shared_dir()
            .ok_or_else(|| "Account linking isn't supported on this platform.".to_string())?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
        if let Some(parent) = marker.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&marker, b"").map_err(|e| e.to_string())?;
        merge_attachments_into_shared(&app)?;
    } else if marker.exists() {
        std::fs::remove_file(&marker).map_err(|e| e.to_string())?;
    }

    Ok(db_url(app))
}

// ---- Settings --------------------------------------------------------------

#[tauri::command]
fn get_settings(prefs: tauri::State<'_, Prefs>) -> Settings {
    prefs.0.lock().expect("settings mutex poisoned").clone()
}

/// Change the fields in `patch`, re-apply anything with a live effect, and
/// save. A hotkey in the patch is always registered, even an unchanged one:
/// the recorder suspended it, and this is what puts it back.
#[tauri::command]
fn save_settings(
    app: AppHandle,
    prefs: tauri::State<'_, Prefs>,
    patch: Patch,
) -> Result<Settings, String> {
    let mut current = prefs.0.lock().expect("settings mutex poisoned");
    let mut next = current.clone();
    patch.apply_to(&mut next);

    if patch.hotkey.is_some() {
        // A rejected accelerator must not leave the app with no hotkey at all,
        // so put the old one back before reporting the failure.
        if let Err(e) = register_hotkey(&app, &next.hotkey) {
            let _ = register_hotkey(&app, &current.hotkey);
            return Err(e);
        }
    }
    if let Err(e) = settings::save(&app, &next) {
        if patch.hotkey.is_some() {
            let _ = register_hotkey(&app, &current.hotkey);
        }
        return Err(e);
    }
    set_topmost_watch(&app, next.stay_on_top_fullscreen);

    *current = next.clone();
    Ok(next)
}

/// One-time carry-over from 0.4.x, which kept these in localStorage. Takes only
/// the fields the file does not mention yet, applies them like the startup
/// does, and saves; the webview then removes its copies.
#[tauri::command]
fn adopt_settings(
    app: AppHandle,
    prefs: tauri::State<'_, Prefs>,
    legacy: Patch,
) -> Result<Settings, String> {
    let mut current = prefs.0.lock().expect("settings mutex poisoned");
    let adopted = legacy.missing_from(&settings::read_raw(&app));
    if adopted.is_empty() {
        return Ok(current.clone());
    }

    let mut next = current.clone();
    adopted.apply_to(&mut next);
    settings::save(&app, &next)?;
    if adopted.hotkey.is_some() {
        register_saved_hotkey(&app, &next.hotkey);
    }
    set_topmost_watch(&app, next.stay_on_top_fullscreen);

    *current = next.clone();
    Ok(next)
}

// ---- Hotkey and topmost ----------------------------------------------------

fn register_hotkey(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let shortcut = Shortcut::from_str(accelerator)
        .map_err(|_| format!("Could not parse accelerator '{accelerator}'"))?;
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(|e| e.to_string())?;
    gs.register(shortcut).map_err(|e| e.to_string())
}

/// The saved hotkey, or the default if the system refuses it (another app may
/// hold the combo). The saved one stays in the file, so the next launch tries
/// it again.
fn register_saved_hotkey(app: &AppHandle, accelerator: &str) {
    if let Err(e) = register_hotkey(app, accelerator) {
        eprintln!("{e}; falling back to {}", settings::DEFAULT_HOTKEY);
        if let Err(e) = register_hotkey(app, settings::DEFAULT_HOTKEY) {
            eprintln!("Failed to register default global shortcut: {e}");
        }
    }
}

/// Temporarily release ALL global shortcuts so the webview can capture raw
/// keystrokes while the user is recording a new binding. Without this, the OS
/// swallows the currently-registered combo and the recorder never "sees" it.
/// `save_settings` or `resume_shortcut` puts it back.
#[tauri::command]
fn suspend_shortcut(app: AppHandle) -> Result<(), String> {
    app.global_shortcut()
        .unregister_all()
        .map_err(|e| e.to_string())
}

/// Re-register the saved hotkey (a recording was cancelled).
#[tauri::command]
fn resume_shortcut(app: AppHandle, prefs: tauri::State<'_, Prefs>) -> Result<(), String> {
    let hotkey = prefs.0.lock().expect("settings mutex poisoned").hotkey.clone();
    register_hotkey(&app, &hotkey)
}

/// Toggle the fullscreen-topmost watchdog. `alwaysOnTop` in tauri.conf.json
/// asserts HWND_TOPMOST once, but a fullscreen game or video regularly steals
/// it back when it (re)gains focus, and Windows treats a maximized borderless
/// app as fullscreen the same way. Re-asserting on an interval — the same
/// trick overlay apps like Discord's use — makes the panel come back on top
/// within a beat instead of staying buried until the other app loses focus.
///
/// Driven by `Settings::stay_on_top_fullscreen`: applied at startup and by
/// the settings commands, never by the webview directly.
fn set_topmost_watch(app: &AppHandle, enabled: bool) {
    app.state::<TopmostWatch>().0.store(enabled, Ordering::Relaxed);
    if enabled {
        if let Some(win) = app.get_webview_window(QUICK_LABEL) {
            let _ = win.set_always_on_top(true);
        }
    }
}

/// Background loop backing [`set_topmost_watch`]. Sleeps between checks so it
/// costs nothing while the setting is off.
fn spawn_topmost_watch(app: AppHandle, flag: Arc<AtomicBool>) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(750));
        if flag.load(Ordering::Relaxed) {
            if let Some(win) = app.get_webview_window(QUICK_LABEL) {
                let _ = win.set_always_on_top(true);
            }
        }
    });
}

// ---- Updates ---------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    current: String,
    latest: Option<String>,
    newer: bool,
    /// Every release an update brings (newer than `current`, up to `latest`),
    /// newest first; empty when there is nothing newer.
    missed: Vec<MissedRelease>,
}

/// One release an update brings and its notes: its CHANGELOG section, as the
/// release job writes it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct MissedRelease {
    version: String,
    notes: Option<String>,
}

fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.trim().trim_start_matches('v').split('.').map(|p| p.parse::<u64>().ok());
    Some((it.next()??, it.next()??, it.next()??))
}

/// The version in a GitHub release answer ("tag_name": "v1.2.3" gives "1.2.3").
fn release_version(body: &Json) -> Option<String> {
    let tag = body.get("tag_name")?.as_str()?.trim();
    let v = tag.strip_prefix('v').unwrap_or(tag);
    (v.len() <= 20 && parse_version(v).is_some()).then(|| v.to_string())
}

/// Release notes longer than this are cut: a CHANGELOG section is far shorter.
const MAX_NOTES_CHARS: usize = 8000;

/// The notes in a GitHub release answer ("body"), cut to [`MAX_NOTES_CHARS`];
/// none when missing or blank. Shown as plain text, never as HTML.
fn release_notes(body: &Json) -> Option<String> {
    let notes: String = body.get("body")?.as_str()?.chars().take(MAX_NOTES_CHARS).collect();
    (!notes.trim().is_empty()).then_some(notes)
}

/// At most this many releases' notes go to the UI.
const MAX_MISSED: usize = 10;

fn flag(release: &Json, key: &str) -> bool {
    release.get(key).and_then(Json::as_bool).unwrap_or(false)
}

/// The releases in a GitHub release list (`list`, any JSON) newer than
/// `current` and up to `latest`, newest first, at most [`MAX_MISSED`]. Drafts,
/// prereleases and tags that are not x.y.z are skipped. The newest is always
/// `latest` with `latest_notes` (from the "latest" answer itself), so a list
/// that failed or lacks it still gives what the update check gave before.
fn missed_releases(
    list: &Json,
    current: &str,
    latest: &str,
    latest_notes: Option<String>,
) -> Vec<MissedRelease> {
    let (Some(from), Some(to)) = (parse_version(current), parse_version(latest)) else {
        return Vec::new();
    };
    let mut found: Vec<((u64, u64, u64), MissedRelease)> = list
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| !flag(r, "draft") && !flag(r, "prerelease"))
        .filter_map(|r| {
            let version = release_version(r)?;
            let v = parse_version(&version)?;
            (v > from && v < to).then(|| (v, MissedRelease { version, notes: release_notes(r) }))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.dedup_by(|a, b| a.0 == b.0);
    let newest = MissedRelease { version: latest.to_string(), notes: latest_notes };
    std::iter::once(newest)
        .chain(found.into_iter().map(|(_, r)| r))
        .take(MAX_MISSED)
        .collect()
}

/// The recent releases ([`RELEASE_LIST`]), or none when GitHub can't be asked.
async fn release_list(http: &reqwest::Client) -> Option<Json> {
    let res = http
        .get(RELEASE_LIST)
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    res.json().await.ok()
}

fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_version(latest), parse_version(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

/// Ask GitHub for the newest published release and, when it is newer, the
/// releases since the running one. Only versions and notes are read;
/// installing is [`install_update`], or the user's own download.
#[tauri::command]
async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let http = app.state::<Http>().0.clone();
    let res = http
        .get(LATEST_RELEASE)
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| "Could not reach GitHub".to_string())?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("GitHub shows no public release yet".into());
    }
    if !res.status().is_success() {
        return Err(format!("GitHub answered {}", res.status()));
    }
    let body: Json = res.json().await.map_err(|_| "Unexpected answer".to_string())?;
    let latest = release_version(&body);
    let newer = latest.as_deref().map_or(false, |l| is_newer(l, &current));
    let missed = match latest.as_deref() {
        Some(l) if newer => {
            let list = release_list(&http).await.unwrap_or(Json::Null);
            missed_releases(&list, &current, l, release_notes(&body))
        }
        _ => Vec::new(),
    };
    Ok(UpdateInfo { current, latest, newer, missed })
}

/// Download the newest release, check its signature against the key built
/// into this app (tauri.conf.json, plugins.updater.pubkey), install it and
/// restart. Anything not signed with the release key is refused. Progress goes
/// out as "update-progress" (0-100, or -1 while the size is unknown). Only the
/// main window may ask.
#[tauri::command]
async fn install_update(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != MAIN_LABEL {
        return Err("Only the main window can install updates".into());
    }
    use tauri_plugin_updater::UpdaterExt;
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| format!("Could not check for the update: {e}"))?
        .ok_or("There is no newer version to install.")?;
    let mut done: usize = 0;
    let progress = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                done += chunk;
                let pct = total.map_or(-1, |t| if t == 0 { -1 } else { (done as u64 * 100 / t) as i64 });
                let _ = progress.emit("update-progress", pct);
            },
            || {},
        )
        .await
        .map_err(|e| format!("Could not install the update: {e}"))?;
    app.restart();
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
fn open_download_page(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(DOWNLOAD_PAGE, None::<&str>)
        .map_err(|e| e.to_string())
}

// ---- Tray ------------------------------------------------------------------

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_i = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_i, &quit_i])?;

    TrayIconBuilder::with_id("main-tray")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Dash")
        .menu(&menu)
        // Menu only on right-click; left-click toggles the quick-add window.
        // (Older Tauri 2.0.x named this `menu_on_left_click`.)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_quick(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

// ---- Schema ----------------------------------------------------------------

fn migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "create_tasks_table",
            sql: "CREATE TABLE IF NOT EXISTS tasks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                due_date TEXT,
                completed INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "create_folders_table",
            // No REFERENCES clause: SQLite leaves foreign keys off by default,
            // so the app clears folder_id itself when a folder is deleted.
            sql: "CREATE TABLE IF NOT EXISTS folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            ALTER TABLE tasks ADD COLUMN folder_id INTEGER;",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "add_task_notes",
            // NOT NULL with an empty default so existing rows (and the frontend)
            // never have to tell "no notes" and NULL apart.
            sql: "ALTER TABLE tasks ADD COLUMN notes TEXT NOT NULL DEFAULT '';",
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "add_task_attachments",
            // A JSON array of { id, name, size }; the files themselves live on
            // disk (see the Attachments section above).
            sql: "ALTER TABLE tasks ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';",
            kind: MigrationKind::Up,
        },
    ]
}

// ---- Startup ---------------------------------------------------------------

/// Whether `version` runs for the first time, noting it in `file`. When that
/// can't be written the answer is no, or it would be yes at every login.
fn first_run_of(file: &Path, version: &str) -> bool {
    if std::fs::read_to_string(file).is_ok_and(|last| last.trim() == version) {
        return false;
    }
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(file, version).is_ok()
}

/// A login launch stays in the tray, except the first one of a new version.
/// The updater restarts the app with the arguments it was started with, so
/// after a login launch it came back with `--hidden` and seemed not to open.
fn starts_in_tray(hidden_flag: bool, first_run: bool) -> bool {
    hidden_flag && !first_run
}

// ---- App entry -------------------------------------------------------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Both the private and the shared database need the same schema, and
    // tauri-plugin-sql keys migrations by connection string, so this runs twice.
    let sql = {
        let mut builder =
            tauri_plugin_sql::Builder::default().add_migrations(LOCAL_DB_URL, migrations());
        if let Some(shared) = shared_db_url() {
            builder = builder.add_migrations(&shared, migrations());
        }
        builder.build()
    };

    let builder = tauri::Builder::default()
        // single-instance MUST be the first plugin registered.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch just surfaces the existing instance.
            show_main(app);
        }))
        .plugin(sql)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_quick(app);
                    }
                })
                .build(),
        );

    // Release builds only. The login entry is one per app name, not per
    // identifier, so a dev build that could touch it would point the real
    // install's entry at a debug exe — which opens a console at every login,
    // or does nothing once that exe is gone.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec![AUTOSTART_FLAG]),
    ));

    builder
        .manage(TopmostWatch(Arc::new(AtomicBool::new(false))))
        .manage(HoldQuick(Arc::new(AtomicBool::new(false))))
        .manage(PopState::default())
        .invoke_handler(tauri::generate_handler![
            save_attachment,
            open_attachment,
            delete_attachment,
            hold_quick,
            hide_quick,
            quick_closed,
            quick_is_open,
            open_main,
            get_settings,
            save_settings,
            adopt_settings,
            suspend_shortcut,
            resume_shortcut,
            db_url,
            private_db_url,
            sharing_supported,
            shared_list_url,
            copy_shared_attachments,
            is_linked,
            set_linked,
            check_update,
            install_update,
            app_version,
            open_download_page
        ])
        .on_window_event(|window, event| match event {
            // Click outside / focus loss closes the quick window.
            WindowEvent::Focused(false)
                if window.label() == QUICK_LABEL
                    && !window.state::<HoldQuick>().0.load(Ordering::Relaxed) =>
            {
                let just_opened = window
                    .state::<PopState>()
                    .opened_at
                    .lock()
                    .expect("opened_at mutex poisoned")
                    .is_some_and(|t| t.elapsed() < BLUR_GRACE);
                if just_opened {
                    // A blip, not a click elsewhere: take the focus back.
                    let _ = window.set_focus();
                } else {
                    close_quick(window.app_handle());
                }
            }
            // Closing the full window hides it to the tray instead of quitting.
            WindowEvent::CloseRequested { api, .. } if window.label() == MAIN_LABEL => {
                api.prevent_close();
                let _ = window.hide();
            }
            _ => {}
        })
        .setup(|app| {
            // On macOS, run as a menu-bar (Accessory) app: no Dock icon.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let handle = app.handle();

            // Before the windows: a webview may call the settings commands as
            // soon as it has loaded.
            let saved = settings::load(handle);
            app.manage(Prefs(Mutex::new(saved.clone())));

            app.manage(Http(
                reqwest::Client::builder()
                    .user_agent(concat!("Dash/", env!("CARGO_PKG_VERSION")))
                    .https_only(true)
                    .build()?,
            ));

            // Windows first: the hotkey and tray below may show them at once.
            build_main(handle)?;
            build_quick(handle)?;

            // Registered here, before any webview has finished loading, so the
            // hotkey works from the moment the tray icon appears.
            register_saved_hotkey(handle, &saved.hotkey);

            build_tray(handle)?;

            let watch_flag = app.state::<TopmostWatch>().0.clone();
            spawn_topmost_watch(handle.clone(), watch_flag);
            set_topmost_watch(handle, saved.stay_on_top_fullscreen);

            // If autostart is on, re-register it so the login entry always points
            // at THIS executable, following the install if it moves (and healing
            // one left on a dev build by an older version).
            #[cfg(not(debug_assertions))]
            {
                let autostart = app.autolaunch();
                if autostart.is_enabled().unwrap_or(false) {
                    let _ = autostart.enable();
                }
            }

            // Launched at login (`--hidden`) → stay in the tray. Any other launch
            // (double-clicking the app, or the restart after an update) → show
            // the main window so it's obvious Dash actually started.
            let first_run = app
                .path()
                .app_config_dir()
                .is_ok_and(|d| first_run_of(&d.join(LAST_RUN_FILE), env!("CARGO_PKG_VERSION")));
            let hidden_flag = std::env::args().any(|a| a == AUTOSTART_FLAG);
            if !starts_in_tray(hidden_flag, first_run) {
                show_main(handle);
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Dash");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_names_cannot_escape_their_folder() {
        assert_eq!(sanitize_file_name("../../evil.exe"), "_.._evil.exe");
        assert_eq!(sanitize_file_name("a\\b/c:d*e?f\"g<h>i|j"), "a_b_c_d_e_f_g_h_i_j");
        assert_eq!(sanitize_file_name("tab\there"), "tab_here");
        assert_eq!(sanitize_file_name("  ...  "), "file");
        assert_eq!(sanitize_file_name(""), "file");
        assert_eq!(sanitize_file_name("..hidden.."), "hidden");
        assert_eq!(sanitize_file_name(&"x".repeat(500)).len(), 120);
        assert_eq!(sanitize_file_name("Grüße 2026.pdf"), "Grüße 2026.pdf");
    }

    #[test]
    fn percent_escapes_decode_to_utf8() {
        assert_eq!(percent_decode("Gr%C3%BC%C3%9Fe.txt"), "Grüße.txt");
        assert_eq!(percent_decode("a%20b"), "a b");
        // Broken escapes are kept as typed rather than dropped.
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("%2"), "%2");
    }

    /// An empty folder of its own for one test.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dash-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_new_version_opens_its_window_once_even_when_started_hidden() {
        let dir = scratch("first-run");
        let file = dir.join("config").join(LAST_RUN_FILE);
        // Coming from a version that kept no such file.
        assert!(!starts_in_tray(true, first_run_of(&file, "1.3.1")));
        assert!(starts_in_tray(true, first_run_of(&file, "1.3.1")));
        assert!(!starts_in_tray(true, first_run_of(&file, "1.4.0")));
        assert!(starts_in_tray(true, first_run_of(&file, "1.4.0")));
        // Started by hand, it always opens.
        assert!(!starts_in_tray(false, first_run_of(&file, "1.4.0")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_version_that_cannot_be_noted_does_not_open_at_every_login() {
        let dir = scratch("first-run-readonly");
        // A folder where the file should be can't be written to.
        assert!(!first_run_of(&dir, "1.3.1"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn copying_an_attachment_keeps_the_original_and_repairs_half_a_copy() {
        let dir = scratch("copy");
        let (from, to) = (dir.join("shared"), dir.join("own"));
        std::fs::create_dir_all(from.join("1-0")).unwrap();
        std::fs::write(from.join("1-0").join("a.txt"), "hello").unwrap();

        copy_attachment(&from, &to, "1-0").unwrap();
        assert_eq!(std::fs::read_to_string(to.join("1-0").join("a.txt")).unwrap(), "hello");

        std::fs::write(to.join("1-0").join("a.txt"), "he").unwrap();
        copy_attachment(&from, &to, "1-0").unwrap();
        assert_eq!(std::fs::read_to_string(to.join("1-0").join("a.txt")).unwrap(), "hello");
        assert_eq!(std::fs::read_dir(to.join("1-0")).unwrap().count(), 1);

        assert_eq!(std::fs::read_to_string(from.join("1-0").join("a.txt")).unwrap(), "hello");
        // A file that is gone doesn't stop the rest.
        copy_attachment(&from, &to, "2-0").unwrap();
        assert!(!to.join("2-0").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attachment_ids_are_digits_and_dashes_only() {
        assert!(valid_attachment_id("1731500000000-0"));
        assert!(!valid_attachment_id(""));
        assert!(!valid_attachment_id(".."));
        assert!(!valid_attachment_id("1/../2"));
        assert!(!valid_attachment_id("C:\\x"));
    }

    #[test]
    fn webviews_only_show_the_apps_own_pages() {
        assert!(is_app_url(&Url::parse("tauri://localhost/index.html").unwrap()));
        assert!(is_app_url(&Url::parse("http://tauri.localhost/quick.html").unwrap()));
        assert!(is_app_url(&Url::parse("https://tauri.localhost/").unwrap()));
        assert!(!is_app_url(&Url::parse("https://evil.example/").unwrap()));
        assert!(!is_app_url(&Url::parse("file:///C:/Windows/win.ini").unwrap()));
        assert!(!is_app_url(&Url::parse("http://localhost:8080/").unwrap()));
        assert!(!is_app_url(&Url::parse("javascript:alert(1)").unwrap()));
    }

    #[test]
    fn the_default_hotkey_is_the_one_startup_used_to_hard_code() {
        use tauri_plugin_global_shortcut::{Code, Modifiers};
        #[cfg(target_os = "macos")]
        let mods = Modifiers::SUPER | Modifiers::SHIFT;
        #[cfg(not(target_os = "macos"))]
        let mods = Modifiers::CONTROL | Modifiers::SHIFT;
        assert_eq!(
            Shortcut::from_str(settings::DEFAULT_HOTKEY).unwrap(),
            Shortcut::new(Some(mods), Code::Space)
        );
    }

    #[test]
    fn versions_compare_numerically() {
        assert_eq!(parse_version("v0.4.0"), Some((0, 4, 0)));
        assert_eq!(parse_version("1.2"), None);
        assert_eq!(parse_version("1.2.x"), None);
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(is_newer("1.0.0", "0.99.99"));
        assert!(!is_newer("0.4.0", "0.4.0"));
        assert!(!is_newer("0.3.9", "0.4.0"));
        assert!(!is_newer("garbage", "0.4.0"));
    }

    #[test]
    fn release_tags_are_read_strictly() {
        let v = |j: &str| release_version(&serde_json::from_str(j).unwrap());
        assert_eq!(v(r#"{"tag_name":"v0.4.1"}"#).as_deref(), Some("0.4.1"));
        assert_eq!(v(r#"{"tag_name":"0.5.0"}"#).as_deref(), Some("0.5.0"));
        assert_eq!(v(r#"{"tag_name":"nightly"}"#), None);
        assert_eq!(v(r#"{"name":"v1.0.0"}"#), None);
        assert_eq!(v(r#"{"tag_name":5}"#), None);
    }

    #[test]
    fn release_notes_are_the_body_cut_to_size() {
        use serde_json::json;
        let notes = "### Added\r\n- One.";
        assert_eq!(release_notes(&json!({ "body": notes })).as_deref(), Some(notes));
        assert_eq!(release_notes(&json!({ "tag_name": "v1.0.0" })), None);
        assert_eq!(release_notes(&json!({ "body": null })), None);
        assert_eq!(release_notes(&json!({ "body": 5 })), None);
        assert_eq!(release_notes(&json!({ "body": "  \n " })), None);
        let long = json!({ "body": "é".repeat(MAX_NOTES_CHARS + 50) });
        assert_eq!(release_notes(&long).unwrap().chars().count(), MAX_NOTES_CHARS);
    }

    #[test]
    fn missed_releases_are_those_since_the_running_one() {
        use serde_json::json;
        let r = |tag: &str, body: &str| json!({ "tag_name": tag, "body": body, "draft": false, "prerelease": false });
        let list = json!([
            r("v1.5.0", "### Added
- Ahead."),
            r("v1.4.0", "### Added
- Latest from the list."),
            { "tag_name": "v1.3.5", "body": "draft", "draft": true, "prerelease": false },
            { "tag_name": "v1.3.6", "body": "beta", "draft": false, "prerelease": true },
            r("v1.2.0", "### Fixed
- Two."),
            r("v1.3.0", "### Added
- Three."),
            r("nightly", "odd"),
            r("v1.1.0", "### Added
- Running."),
            r("v1.0.0", "### Added
- Older."),
            { "tag_name": "v1.2.5", "body": null },
            5,
        ]);
        let got = missed_releases(&list, "1.1.0", "1.4.0", Some("### Added
- Latest.".into()));
        let versions: Vec<&str> = got.iter().map(|m| m.version.as_str()).collect();
        assert_eq!(versions, ["1.4.0", "1.3.0", "1.2.5", "1.2.0"]);
        // The newest's notes come from the "latest" answer, the rest from the list.
        assert_eq!(got[0].notes.as_deref(), Some("### Added
- Latest."));
        assert_eq!(got[1].notes.as_deref(), Some("### Added
- Three."));
        assert_eq!(got[2].notes, None);
    }

    #[test]
    fn missed_releases_fall_back_to_the_latest_alone() {
        use serde_json::json;
        let only = |list: &Json| missed_releases(list, "1.0.0", "1.1.0", Some("n".into()));
        let latest = vec![MissedRelease { version: "1.1.0".into(), notes: Some("n".into()) }];
        assert_eq!(only(&Json::Null), latest);
        assert_eq!(only(&json!({ "message": "rate limited" })), latest);
        assert_eq!(only(&json!([])), latest);
        assert!(missed_releases(&json!([]), "1.0.0", "garbage", None).is_empty());
    }

    #[test]
    fn missed_releases_are_capped_and_deduplicated() {
        use serde_json::json;
        let list: Vec<Json> = (1..=20)
            .flat_map(|i| [json!({ "tag_name": format!("v1.{i}.0") }), json!({ "tag_name": format!("1.{i}.0") })])
            .collect();
        let got = missed_releases(&Json::Array(list), "1.0.0", "1.20.0", None);
        assert_eq!(got.len(), MAX_MISSED);
        let versions: Vec<String> = got.iter().map(|m| m.version.clone()).collect();
        let want: Vec<String> = (11..=20).rev().map(|i| format!("1.{i}.0")).collect();
        assert_eq!(versions, want);
    }
}
