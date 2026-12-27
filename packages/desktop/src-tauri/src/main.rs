#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod clipboard;
mod config;
use activity::{desktop_activity, desktop_set_notifications};
mod development;
mod display_recovery;
mod native_terminal;
use native_terminal::{desktop_native_terminal_layout, desktop_native_terminal_prepare, desktop_native_terminal_status, NativeTerminalState};
mod runtime;
mod speech;
mod speech_models;
use clipboard::desktop_write_clipboard;
use speech::{desktop_speech_control, desktop_speech_speak, desktop_speech_voices};
use speech_models::{desktop_kokoro_prepare, desktop_whisper_prepare};

use config::{DesktopConfig, DesktopStatus};
use std::{
    ffi::{CStr, CString},
    os::raw::c_char,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

struct DesktopState {
    config: DesktopConfig,
    initializing: Mutex<bool>,
}
static UPDATE_TRANSACTION: Mutex<()> = Mutex::new(());
static APPLICATION: OnceLock<tauri::AppHandle> = OnceLock::new();
static PENDING_SESSION: Mutex<Option<String>> = Mutex::new(None);

#[cfg(target_os = "macos")]
extern "C" {
    fn ac_start_updates() -> bool;
    fn ac_check_updates() -> bool;
    fn ac_set_login(enabled: bool) -> bool;
    fn ac_may_terminate() -> bool;
    fn ac_initialize_notifications();
    fn ac_enable_notifications() -> bool;
    fn ac_notify_session(identifier: *const c_char, title: *const c_char) -> bool;
    fn ac_observe_window(window: *mut std::ffi::c_void);
}

#[no_mangle]
pub unsafe extern "C" fn ac_open_session(identifier: *const c_char) {
    if identifier.is_null() {
        return;
    }
    let session = CStr::from_ptr(identifier).to_string_lossy().into_owned();
    if !valid_session_id(&session) {
        return;
    }
    if let Ok(mut pending) = PENDING_SESSION.lock() {
        *pending = Some(session.clone());
    }
    if let Some(app) = APPLICATION.get() {
        focus(app);
        let _ = app.emit("desktop:open-session", session);
    }
}

fn valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
}

#[tauri::command]
fn desktop_pending_session() -> Option<String> {
    PENDING_SESSION.lock().ok()?.take()
}

#[tauri::command]
async fn desktop_enable_notifications() -> Result<(), String> {
    if tauri::async_runtime::spawn_blocking(|| unsafe { ac_enable_notifications() })
        .await
        .map_err(|e| e.to_string())?
    {
        Ok(())
    } else {
        Err("Notifications require an installed Agent Canvas.app bundle. If installed, check Agent Canvas in System Settings → Notifications.".into())
    }
}

#[tauri::command]
async fn desktop_notify_session(session_id: String, title: String) -> Result<(), String> {
    if !valid_session_id(&session_id) || title.len() > 256 {
        return Err("Invalid notification".into());
    }
    let id = CString::new(session_id).map_err(|_| "Invalid session")?;
    let title = CString::new(title).map_err(|_| "Invalid title")?;
    if tauri::async_runtime::spawn_blocking(move || unsafe {
        ac_notify_session(id.as_ptr(), title.as_ptr())
    })
    .await
    .map_err(|e| e.to_string())?
    {
        Ok(())
    } else {
        Err("The notification could not be delivered.".into())
    }
}

#[tauri::command]
fn desktop_show_startup(window: tauri::WebviewWindow) -> Result<(), String> {
    window
        .navigate(display_recovery::startup_url(false))
        .map_err(|e| e.to_string())
}

#[no_mangle]
pub extern "C" fn ac_runtime_prepare_update() -> bool {
    let Ok(_lock) = UPDATE_TRANSACTION.lock() else {
        return false;
    };
    let Ok(config) = DesktopConfig::load() else {
        return false;
    };
    if config.is_development() { return false; }
    match runtime::prepare_update(&config) {
        Ok(()) => {
            let _ = runtime::private_write(
                &config.install_dir.join("desktop-update-message"),
                b"The update is ready to install. Agent Canvas will reopen after installation.",
                false,
            );
            true
        }
        Err(message) => {
            let _ = runtime::private_write(
                &config.install_dir.join("desktop-update-message"),
                format!("Update waiting: {message}").as_bytes(),
                false,
            );
            false
        }
    }
}

#[no_mangle]
pub extern "C" fn ac_runtime_cancel_update() {
    let Ok(_lock) = UPDATE_TRANSACTION.lock() else {
        return;
    };
    if let Ok(config) = DesktopConfig::load() {
        if config.is_development() { return; }
        let _ = std::fs::remove_file(config.install_dir.join("desktop-update-message"));
        if config.install_dir.join("desktop-maintenance").exists() {
            let _ = runtime::finish_activation(&config);
            if let Ok(executable) = std::env::current_exe() {
                if let Some(contents) = executable.parent().and_then(|path| path.parent()) {
                    let _ = std::process::Command::new("/usr/bin/open")
                        .arg("--env")
                        .arg(format!(
                            "AGENT_CANVAS_INSTALL_DIR={}",
                            config.install_dir.display()
                        ))
                        .arg("--env")
                        .arg(format!("AGENT_CANVAS_DAEMON_PORT={}", config.port))
                        .arg(contents.join("Library/LoginItems/Agent Canvas Host.app"))
                        .status();
                }
            }
        }
    }
}

#[tauri::command]
async fn desktop_status(state: tauri::State<'_, DesktopState>) -> Result<DesktopStatus, String> {
    let config = state.config.clone();
    tauri::async_runtime::spawn_blocking(move || runtime::status(&config))
        .await
        .map_err(|e| e.to_string())
}

fn supervisor_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let contents = executable
        .parent()
        .and_then(|p| p.parent())
        .ok_or("Application path is unavailable")?;
    let bundled = contents.join("Library/LoginItems/Agent Canvas Host.app");
    if bundled.is_dir() {
        return Ok(bundled);
    }
    if cfg!(debug_assertions) {
        let development = app
            .path()
            .resource_dir()
            .map_err(|e| e.to_string())?
            .join("runtime/Agent Canvas Host.app");
        if development.is_dir() {
            return Ok(development);
        }
    }
    Err("The signed Agent Canvas Host helper is missing. Reinstall Agent Canvas.".into())
}

#[tauri::command]
async fn desktop_initialize(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopState>,
) -> Result<DesktopStatus, String> {
    state.config.require_managed_runtime()?;
    let resources = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("runtime");
    {
        let mut busy = state
            .initializing
            .lock()
            .map_err(|_| "Startup lock failed")?;
        if *busy {
            return Err("Startup is already in progress".into());
        }
        *busy = true;
    }
    let config = state.config.clone();
    let helper = supervisor_path(&app);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _transaction = UPDATE_TRANSACTION.lock().map_err(|_| "Update lock failed")?;
        let mut current = runtime::status(&config);
        if current.phase == "ready" { return Ok(current); }
        if current.phase == "incompatible" && current.can_initialize {
            runtime::prepare_update(&config)?;
            current = runtime::status(&config);
        }
        if current.phase != "stopped" { return Err(current.message); }
        let helper = helper?;
        let bundled = runtime::manifest(&resources)?;
        let installed = runtime::manifest(&config.install_dir.join("current")).ok();
        if installed.as_ref().map(|value| &value.release_id) != Some(&bundled.release_id) {
            if installed.is_some() { runtime::backup(&config)?; }
            runtime::install(&config, &resources)?;
        }
        let opened = std::process::Command::new("/usr/bin/open")
            .arg("--env").arg(format!("AGENT_CANVAS_INSTALL_DIR={}", config.install_dir.display()))
            .arg("--env").arg(format!("AGENT_CANVAS_DAEMON_PORT={}", config.port))
            .arg(&helper).status().map_err(|e| e.to_string())?;
        if !opened.success() { return Err("Agent Canvas Host could not be opened".into()); }
        if config.install_dir.join("desktop-maintenance").exists() { runtime::supervisor_request(&config, "run")?; }
        let deadline = Instant::now() + Duration::from_secs(150);
        loop {
            let current = runtime::status(&config);
            if current.phase == "ready" { runtime::finish_activation(&config)?; return Ok(current); }
            if Instant::now() >= deadline {
                if config.install_dir.join("desktop-transaction.json").exists() {
                    runtime::rollback(&config)?;
                    return Err("The new runtime failed health checks. The previous runtime and data were restored. Open logs before retrying the update.".into());
                }
                return Err("The supervisor has not made the daemon ready. Open its logs and retry.".into());
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }).await.map_err(|e| e.to_string()).and_then(|value| value);
    *state
        .initializing
        .lock()
        .map_err(|_| "Startup lock failed")? = false;
    result
}

#[tauri::command]
async fn desktop_open_control(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DesktopState>,
) -> Result<(), String> {
    let config = state.config.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _transaction = UPDATE_TRANSACTION
            .lock()
            .map_err(|_| "Update lock failed")?;
        let current = runtime::status(&config);
        if current.phase != "ready" {
            return Err(current.message);
        }
        // Recover if the interface exited after activation became healthy but
        // before its admission barrier was cleared. Never clear Sparkle's
        // separate update-preparation barrier from a navigation command.
        if !config.is_development() && std::fs::read_to_string(config.install_dir.join("desktop-maintenance"))
            .is_ok_and(|value| value.trim() == "activation")
        {
            runtime::finish_activation(&config)?;
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())??;
    window
        .navigate(
            state.config.origin().parse()
                .map_err(|_| "Invalid local URL")?,
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn desktop_open_logs(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopState>,
) -> Result<(), String> {
    if state.config.is_development() {
        return Err("Development logs are in the terminals running bun run dev and bun run dev:desktop.".into());
    }
    let directory = state.config.install_dir.join("logs");
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(directory.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn desktop_set_login(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopState>,
    enabled: bool,
) -> Result<(), String> {
    let config = state.config.clone();
    config.require_managed_runtime()?;
    if !enabled {
        let check = config.clone();
        // SMAppService.unregister terminates a running login-item helper.
        // Do not interrupt supervision while that helper owns active work.
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            if runtime::status(&check).phase == "stopped" { return Ok(()); }
            let readiness: serde_json::Value = runtime::client()?
                .get(format!("{}/api/desktop/update-readiness", check.origin()))
                .send().map_err(|error| error.to_string())?
                .error_for_status().map_err(|error| error.to_string())?
                .json().map_err(|error| error.to_string())?;
            if readiness["protocol"] != 1 || readiness["ready"] != true {
                return Err("Finish or stop local sessions and workflows before disabling login startup; macOS restarts the helper when this registration changes.".into());
            }
            Ok(())
        }).await.map_err(|error| error.to_string())??;
    }
    let handle = app.clone();
    native_action(
        app,
        move || unsafe { ac_set_login(enabled) },
        "macOS could not change login startup. Check System Settings → General → Login Items.",
    )
    .await?;
    if !enabled {
        let helper = supervisor_path(&handle)?;
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let opened = std::process::Command::new("/usr/bin/open")
                .arg("--env").arg(format!("AGENT_CANVAS_INSTALL_DIR={}", config.install_dir.display()))
                .arg("--env").arg(format!("AGENT_CANVAS_DAEMON_PORT={}", config.port))
                .arg(helper).status().map_err(|error| error.to_string())?;
            if opened.success() { Ok(()) } else { Err("Login startup was disabled, but Host could not reopen. Open Agent Canvas Host to restore supervision.".into()) }
        }).await.map_err(|error| error.to_string())??;
    }
    Ok(())
}

#[tauri::command]
async fn desktop_check_updates(app: tauri::AppHandle) -> Result<(), String> {
    app.state::<DesktopState>().config.require_managed_runtime()?;
    if !cfg!(has_sparkle) {
        return Err("Updates are available in signed release builds.".into());
    }
    native_action(
        app,
        || unsafe { ac_check_updates() },
        "The update feed or signing key is unavailable in this build.",
    )
    .await
}

async fn native_action(
    app: tauri::AppHandle,
    action: impl FnOnce() -> bool + Send + 'static,
    error: &'static str,
) -> Result<(), String> {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = send.send(action());
    })
    .map_err(|e| e.to_string())?;
    let succeeded = tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    if succeeded {
        Ok(())
    } else {
        Err(error.into())
    }
}

fn focus(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    let config = DesktopConfig::load().expect("Invalid local Agent Canvas configuration");
    let origin = config.origin();
    let native_terminal = NativeTerminalState::from_environment(&config).expect("Invalid native terminal configuration");
    display_recovery::install(tauri::Builder::default())
        .register_asynchronous_uri_scheme_protocol("speech-model", |context, request, responder| {
            let app = context.app_handle().clone();
            let label = context.webview_label().to_string();
            tauri::async_runtime::spawn_blocking(move || responder.respond(speech_models::response(&app, &label, &request)));
        })
        .plugin(tauri_plugin_single_instance::init(|app, _, _| focus(app)))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(DesktopState { config, initializing: Mutex::new(false) })
        .manage(native_terminal)
        .invoke_handler(tauri::generate_handler![desktop_activity, desktop_set_notifications, desktop_status, desktop_initialize, desktop_open_control, desktop_open_logs, desktop_set_login, desktop_check_updates, desktop_enable_notifications, desktop_notify_session, desktop_pending_session, desktop_show_startup, desktop_kokoro_prepare, desktop_whisper_prepare, desktop_speech_voices, desktop_speech_speak, desktop_speech_control, desktop_write_clipboard, desktop_native_terminal_status, desktop_native_terminal_prepare, desktop_native_terminal_layout])
        .setup(move |app| {
            let _ = APPLICATION.set(app.handle().clone());
            native_terminal::initialize_resources(app.handle(), &app.state::<DesktopState>().config)?;
            unsafe { ac_initialize_notifications(); }
            let handle = app.handle().clone();
            let popup_handle = handle.clone();
            let allowed_origin = origin.clone();
            let mut window_config = app.config().app.windows[0].clone();
            // Development connects directly to the running frontend.
            if app.state::<DesktopState>().config.is_development() {
                window_config.url = tauri::WebviewUrl::External(
                    origin.parse()?);
            }
            let window = tauri::WebviewWindowBuilder::from_config(app, &window_config)?
                .on_navigation(move |url| {
                    if url.origin().ascii_serialization() == allowed_origin || (url.scheme() == "tauri" && url.host_str() == Some("localhost")) ||
                        (cfg!(debug_assertions) && url.origin().ascii_serialization() == "http://localhost:1420") {
                        native_terminal::hide_for_navigation();
                        return true;
                    }
                    if ["https", "http", "mailto"].contains(&url.scheme()) { let _ = handle.opener().open_url(url.as_str(), None::<&str>); }
                    false
                })
                .on_new_window(move |url, _| {
                    if ["https", "http", "mailto"].contains(&url.scheme()) { let _ = popup_handle.opener().open_url(url.as_str(), None::<&str>); }
                    tauri::webview::NewWindowResponse::Deny
                }).build()?;
            unsafe { ac_observe_window(window.ns_window()?); }
            activity::start(app.state::<DesktopState>().config.clone());
            // Grant the exact configured local UI access only to explicit commands.
            // No wildcard host, shell, process, credential or filesystem capability.
            app.add_capability(serde_json::json!({
                "identifier": "local-control", "windows": ["main"], "local": false,
                "remote": { "urls": [format!("{origin}/*")] },
                "permissions": ["core:event:default", "core:window:allow-set-title", "core:window:allow-set-focus",
                    "core:window:allow-start-dragging", "core:window:allow-internal-toggle-maximize",
                    "allow-desktop-activity", "allow-desktop-set-notifications", "allow-desktop-status", "allow-desktop-open-logs", "allow-desktop-set-login", "allow-desktop-check-updates",
                    "allow-desktop-enable-notifications", "allow-desktop-notify-session", "allow-desktop-pending-session", "allow-desktop-show-startup",
                    "allow-desktop-kokoro-prepare", "allow-desktop-speech-voices", "allow-desktop-speech-speak", "allow-desktop-speech-control",
                    "allow-desktop-write-clipboard", "allow-desktop-native-terminal-status", "allow-desktop-native-terminal-prepare", "allow-desktop-native-terminal-layout",
                    "dialog:allow-open", "dialog:allow-save", "dialog:allow-message",
                    { "identifier": "opener:allow-open-url", "allow": [{ "url": "https://*" }, { "url": "http://*" }, { "url": "mailto:*" }] }
                ]
            }).to_string())?;
            let menu = tauri::menu::Menu::default(app.handle())?;
            let new_session = tauri::menu::MenuItemBuilder::with_id("new-session", "New Session").accelerator("CmdOrCtrl+N").build(app)?;
            let search = tauri::menu::MenuItemBuilder::with_id("search", "Search and Commands").accelerator("CmdOrCtrl+K").build(app)?;
            let settings = tauri::menu::MenuItemBuilder::with_id("settings", "Settings…").accelerator("CmdOrCtrl+,").build(app)?;
            let reload = tauri::menu::MenuItemBuilder::with_id("reload-interface", "Reload Interface").accelerator("CmdOrCtrl+R").build(app)?;
            let updates = tauri::menu::MenuItemBuilder::with_id("updates", "Check for Updates…")
                .enabled(!app.state::<DesktopState>().config.is_development()).build(app)?;
            let workspace = tauri::menu::SubmenuBuilder::new(app, "Workspace")
                .item(&new_session).item(&search)
                .separator().text("sessions", "Sessions").text("projects", "Projects")
                .text("workflows", "Workflows").text("automations", "Automations").text("canvas", "Canvas").text("fleet", "Fleet")
                .separator().item(&settings).item(&reload).item(&updates).build()?;
            menu.append(&workspace)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| {
                if event.id().as_ref() == "reload-interface" {
                    if let Some(window) = app.get_webview_window("main") { let _ = window.reload(); }
                }
                else if event.id().as_ref() == "updates" { let app = app.clone(); tauri::async_runtime::spawn(async move { let _ = desktop_check_updates(app).await; }); }
                else { focus(app); let _ = app.emit("desktop:navigate", event.id().as_ref()); }
            });
            #[cfg(target_os = "macos")]
            if !app.state::<DesktopState>().config.is_development() { unsafe { ac_start_updates(); } }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event { api.prevent_close(); let _ = window.hide(); }
        })
        .build(tauri::generate_context!()).expect("Could not build Agent Canvas")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = &event {
                if !unsafe { ac_may_terminate() } { api.prevent_exit(); focus(app); }
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event { focus(app); }
        });
}
