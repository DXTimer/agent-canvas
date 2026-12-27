// macOS native viewers. The daemon admits local sessions; IPC never supplies commands.
use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Clone, Default)]
pub struct NativeTerminalState {
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    rmux: std::path::PathBuf,
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    daemon_origin: String,
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    prepared_sessions: std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<String>>>,
}

impl NativeTerminalState {
    pub fn from_environment(config: &crate::config::DesktopConfig) -> Result<Self, String> {
        #[cfg(all(target_os = "macos", has_native_ghostty))]
        {
            let installed = config.install_dir.join("current/bin/rmux");
            let rmux = if config.is_development() {
                std::env::var_os("AGENT_CANVAS_RMUX_BINARY")
                    .map(std::path::PathBuf::from)
                    .or_else(|| {
                        std::env::var_os("PATH").and_then(|path| {
                            std::env::split_paths(&path)
                                .map(|dir| dir.join("rmux"))
                                .find(|path| path.is_absolute() && path.is_file())
                        })
                    })
                    .unwrap_or(installed)
            } else {
                installed
            };
            Ok(Self {
                rmux,
                daemon_origin: config.daemon_origin(),
                prepared_sessions: Default::default(),
            })
        }
        #[cfg(not(all(target_os = "macos", has_native_ghostty)))]
        {
            let _ = config;
            Ok(Self::default())
        }
    }
}

// Packaged resources travel with the app. Development uses the pinned build's
// resources; neither installed users nor developers need prototype launch flags.
pub fn initialize_resources(
    app: &tauri::AppHandle,
    config: &crate::config::DesktopConfig,
) -> Result<(), String> {
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    {
        let bundled = app
            .path()
            .resource_dir()
            .ok()
            .map(|root| root.join("runtime/ghostty"));
        let resources = if let Some(bundled) = bundled.filter(|path| path.is_dir()) {
            bundled
        } else if config.is_development() {
            std::path::PathBuf::from(env!("AGENT_CANVAS_GHOSTTY_RESOURCES"))
        } else {
            return Err("Bundled Ghostty resources are missing".into());
        };
        if !resources.join("themes").is_dir() {
            return Err("Ghostty theme resources are missing".into());
        }
        std::env::set_var("GHOSTTY_RESOURCES_DIR", resources);
    }
    #[cfg(not(all(target_os = "macos", has_native_ghostty)))]
    let _ = (app, config);
    Ok(())
}

#[derive(Serialize)]
pub struct NativeTerminalStatus {
    available: bool,
}

pub fn hide_for_navigation() {
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    unsafe {
        extern "C" {
            fn ac_native_terminal_hide_for_navigation();
        }
        ac_native_terminal_hide_for_navigation();
    }
}

#[tauri::command]
pub fn desktop_native_terminal_status() -> NativeTerminalStatus {
    NativeTerminalStatus {
        available: cfg!(all(target_os = "macos", has_native_ghostty)),
    }
}

#[cfg(any(test, all(target_os = "macos", has_native_ghostty)))]
fn local_terminal_allowed(
    local_host_id: &str,
    host: &serde_json::Value,
    session: &serde_json::Value,
    session_id: &str,
) -> bool {
    host["id"].as_str() == Some(local_host_id)
        && host["pairing"]["readOnly"].as_bool() != Some(true)
        && host["pairing"]["terminalPermission"].as_bool() != Some(false)
        && host["capabilities"].as_array().is_some_and(|capabilities| {
            capabilities.iter().any(|capability| {
                capability["id"] == "terminal.rmux" && capability["available"] == true
            })
        })
        && session["id"].as_str() == Some(session_id)
        && session["hostId"].as_str() == Some(local_host_id)
        && !matches!(session["access"].as_str(), Some("none" | "read"))
        && matches!(
            session["status"].as_str(),
            Some("running" | "needs_attention")
        )
        && session["runtimeAttachment"]["backend"] == "rmux-control"
        && session["runtimeAttachment"]["state"] == "attached"
        && session["placement"]["ownerHostId"]
            .as_str()
            .is_none_or(|owner| owner == local_host_id)
        && session["placement"]["conflictingOwnerHostIds"]
            .as_array()
            .is_none_or(Vec::is_empty)
}

#[tauri::command]
pub async fn desktop_native_terminal_prepare(
    app: tauri::AppHandle,
    session_id: String,
    host_id: Option<String>,
) -> Result<bool, String> {
    if !crate::valid_session_id(&session_id) {
        return Err("Invalid native terminal session ID".into());
    }
    let state = app.state::<NativeTerminalState>().inner().clone();
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let client = crate::runtime::client()?;
            let health: serde_json::Value = client
                .get(format!("{}/health", state.daemon_origin))
                .send()
                .map_err(|e| e.to_string())?
                .error_for_status()
                .map_err(|e| e.to_string())?
                .json()
                .map_err(|e| e.to_string())?;
            // Older daemons cannot coordinate a native viewer with browsers.
            // Retain the JS renderer until both sides support the lease protocol.
            if health["nativeTerminalViewport"].as_u64() != Some(1) {
                return Ok(false);
            }
            let local_host_id = health["hostId"]
                .as_str()
                .ok_or("Missing local host identity")?;
            if host_id.as_deref().is_some_and(|host| host != local_host_id) {
                return Ok(false);
            }
            let hosts: Vec<serde_json::Value> = client
                .get(format!("{}/api/hosts", state.daemon_origin))
                .send()
                .map_err(|e| e.to_string())?
                .error_for_status()
                .map_err(|e| e.to_string())?
                .json()
                .map_err(|e| e.to_string())?;
            let ids = serde_json::to_string(&[&session_id]).map_err(|e| e.to_string())?;
            let page: serde_json::Value = client
                .get(format!("{}/api/sessions/page", state.daemon_origin))
                .query(&[
                    ("scope", "local"),
                    ("runtime_state", "read"),
                    ("sessionIds", ids.as_str()),
                ])
                .send()
                .map_err(|e| e.to_string())?
                .error_for_status()
                .map_err(|e| e.to_string())?
                .json()
                .map_err(|e| e.to_string())?;
            let Some(host) = hosts.iter().find(|host| host["id"] == local_host_id) else {
                return Ok(false);
            };
            let Some(session) = page["sessions"]
                .as_array()
                .and_then(|sessions| sessions.iter().find(|session| session["id"] == session_id))
            else {
                return Ok(false);
            };
            if !local_terminal_allowed(local_host_id, host, session, &session_id) {
                return Ok(false);
            }
            let endpoint = format!("agent-canvas-{session_id}");
            let exists = std::process::Command::new(&state.rmux)
                .args(["-L", &endpoint, "has-session", "-t", &endpoint])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map_err(|e| e.to_string())?
                .success();
            if exists {
                let mut prepared = state.prepared_sessions.lock().map_err(|e| e.to_string())?;
                prepared.retain(|id| id != &session_id);
                prepared.push_back(session_id);
                // Admission records are bounded; no growth with session navigation.
                while prepared.len() > 32 {
                    prepared.pop_front();
                }
            }
            Ok(exists)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(all(target_os = "macos", has_native_ghostty)))]
    {
        let _ = (host_id, state);
        Ok(false)
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
}

impl TerminalBounds {
    fn validate(self) -> Result<Self, String> {
        let values = [
            self.x,
            self.y,
            self.width,
            self.height,
            self.viewport_width,
            self.viewport_height,
        ];
        if values
            .iter()
            .any(|v| !v.is_finite() || *v < 0.0 || *v > 32768.0)
            || self.width < 1.0
            || self.height < 1.0
            || self.viewport_width < 1.0
            || self.viewport_height < 1.0
            || self.x + self.width > self.viewport_width + 1.0
            || self.y + self.height > self.viewport_height + 1.0
        {
            return Err("Invalid native terminal content bounds".into());
        }
        Ok(self)
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExclusion {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    corner_radius: f64,
}

fn validate_exclusions(
    exclusions: &[TerminalExclusion],
    bounds: Option<TerminalBounds>,
) -> Result<(), String> {
    if exclusions.is_empty() {
        return Ok(());
    }
    let bounds = bounds.ok_or("Hidden terminals cannot have tooltip exclusions")?;
    if exclusions.len() > 32 {
        return Err("Too many native terminal tooltip exclusions".into());
    }
    for exclusion in exclusions {
        // Retain the full rounded box even when its edge is outside the viewport.
        let values = [
            exclusion.x,
            exclusion.y,
            exclusion.width,
            exclusion.height,
            exclusion.corner_radius,
        ];
        if values.iter().any(|v| !v.is_finite() || v.abs() > 32768.0)
            || exclusion.width < 1.0
            || exclusion.height < 1.0
            || exclusion.x >= bounds.viewport_width
            || exclusion.y >= bounds.viewport_height
            || exclusion.x + exclusion.width <= 0.0
            || exclusion.y + exclusion.height <= 0.0
            || exclusion.corner_radius < 0.0
            || exclusion.corner_radius > exclusion.width.min(exclusion.height) / 2.0
        {
            return Err("Invalid native terminal tooltip exclusion".into());
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalColorScheme {
    Light,
    Dark,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalAppearance {
    color_scheme: TerminalColorScheme,
    font_size: f32,
}
impl TerminalAppearance {
    fn validate(self) -> Result<Self, String> {
        if !self.font_size.is_finite() || !(6.5..=26.0).contains(&self.font_size) {
            return Err("Invalid native terminal font size".into());
        }
        Ok(self)
    }
}

#[tauri::command]
pub async fn desktop_native_terminal_layout(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    session_id: String,
    bounds: Option<TerminalBounds>,
    focus: bool,
    exclusions: Option<Vec<TerminalExclusion>>,
    appearance: Option<TerminalAppearance>,
    release: bool,
) -> Result<(), String> {
    let bounds = bounds.map(TerminalBounds::validate).transpose()?;
    let exclusions = exclusions.unwrap_or_default();
    validate_exclusions(&exclusions, bounds)?;
    let appearance = appearance.map(TerminalAppearance::validate).transpose()?;
    let state = app.state::<NativeTerminalState>().inner().clone();
    #[cfg(all(target_os = "macos", has_native_ghostty))]
    {
        if !crate::valid_session_id(&session_id)
            || !state
                .prepared_sessions
                .lock()
                .map_err(|e| e.to_string())?
                .contains(&session_id)
        {
            return Err("Native terminal session was not admitted by the local daemon".into());
        }
        crate::native_action(
            app,
            move || {
                extern "C" {
                    fn ac_native_terminal_layout(
                        window: *mut std::ffi::c_void,
                        rmux: *const std::ffi::c_char,
                        session: *const std::ffi::c_char,
                        x: f64,
                        y: f64,
                        width: f64,
                        height: f64,
                        viewport_width: f64,
                        viewport_height: f64,
                        visible: bool,
                        focus: bool,
                        exclusions: *const TerminalExclusion,
                        exclusion_count: usize,
                        dark: bool,
                        font_size: f32,
                        release: bool,
                    ) -> bool;
                }
                let Ok(nswindow) = window.ns_window() else {
                    return false;
                };
                let Ok(rmux) = std::ffi::CString::new(state.rmux.to_string_lossy().as_bytes())
                else {
                    return false;
                };
                let Ok(endpoint) = std::ffi::CString::new(format!("agent-canvas-{session_id}"))
                else {
                    return false;
                };
                let frame = bounds.unwrap_or(TerminalBounds {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 0.0,
                    viewport_width: 1.0,
                    viewport_height: 1.0,
                });
                unsafe {
                    ac_native_terminal_layout(
                        nswindow,
                        rmux.as_ptr(),
                        endpoint.as_ptr(),
                        frame.x,
                        frame.y,
                        frame.width,
                        frame.height,
                        frame.viewport_width,
                        frame.viewport_height,
                        bounds.is_some(),
                        focus,
                        exclusions.as_ptr(),
                        exclusions.len(),
                        appearance
                            .is_none_or(|a| matches!(a.color_scheme, TerminalColorScheme::Dark)),
                        appearance.map_or(13.0, |a| a.font_size),
                        release,
                    )
                }
            },
            "Ghostty could not update its content view",
        )
        .await
    }
    #[cfg(not(all(target_os = "macos", has_native_ghostty)))]
    {
        let _ = (
            window, session_id, bounds, focus, exclusions, appearance, release, state,
        );
        Err("Native Ghostty is unavailable in this build".into())
    }
}

#[no_mangle]
#[cfg(all(target_os = "macos", has_native_ghostty))]
pub extern "C" fn ac_native_terminal_event(
    endpoint: *const std::ffi::c_char,
    action: *const std::ffi::c_char,
) {
    use tauri::Emitter;
    if endpoint.is_null() || action.is_null() {
        return;
    }
    let endpoint = unsafe { std::ffi::CStr::from_ptr(endpoint) }.to_string_lossy();
    let action = unsafe { std::ffi::CStr::from_ptr(action) }.to_string_lossy();
    if let Some(session_id) = endpoint.strip_prefix("agent-canvas-") {
        if let Some(app) = crate::APPLICATION.get() {
            let _ = app.emit(
                "desktop:native-terminal-event",
                serde_json::json!({ "sessionId": session_id, "action": action }),
            );
        }
    }
}

#[no_mangle]
#[cfg(all(target_os = "macos", has_native_ghostty))]
pub extern "C" fn ac_native_terminal_geometry(
    nswindow: *mut std::ffi::c_void,
    endpoint: *const std::ffi::c_char,
    cols: u32,
    rows: u32,
    visible: bool,
    focused: bool,
) {
    use tauri::Emitter;
    if endpoint.is_null() {
        return;
    }
    let endpoint = unsafe { std::ffi::CStr::from_ptr(endpoint) }.to_string_lossy();
    if let Some(session_id) = endpoint.strip_prefix("agent-canvas-") {
        if let Some(app) = crate::APPLICATION.get() {
            for window in app.webview_windows().into_values() {
                if window.ns_window().ok() != Some(nswindow) {
                    continue;
                }
                let _ = app.emit_to(
                    window.label(),
                    "desktop:native-terminal-event",
                    serde_json::json!({ "sessionId": session_id, "action": "geometry",
                        "cols": cols, "rows": rows, "visible": visible, "focused": focused }),
                );
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appearance_accepts_supported_zoom_and_rejects_invalid_sizes() {
        for size in [6.5, 13.0, 26.0] {
            assert!(TerminalAppearance {
                color_scheme: TerminalColorScheme::Light,
                font_size: size
            }
            .validate()
            .is_ok());
        }
        for size in [f32::NAN, f32::INFINITY, 0.0, 6.4, 26.1] {
            assert!(TerminalAppearance {
                color_scheme: TerminalColorScheme::Dark,
                font_size: size
            }
            .validate()
            .is_err());
        }
    }

    #[test]
    fn only_writable_local_attached_rmux_sessions_are_admitted() {
        let host = serde_json::json!({
            "id": "local", "pairing": {"readOnly": false, "terminalPermission": true},
            "capabilities": [{"id": "terminal.rmux", "available": true}]
        });
        let session = serde_json::json!({
            "id": "selected", "hostId": "local", "status": "running",
            "runtimeAttachment": {"state": "attached", "backend": "rmux-control"},
            "placement": {"ownerHostId": "local", "conflictingOwnerHostIds": []}
        });
        assert!(local_terminal_allowed("local", &host, &session, "selected"));
        for (pointer, value) in [
            ("/hostId", serde_json::json!("remote")),
            ("/status", serde_json::json!("archived")),
            ("/runtimeAttachment/backend", serde_json::json!("node-pty")),
            ("/runtimeAttachment/state", serde_json::json!("detached")),
            ("/placement/ownerHostId", serde_json::json!("remote")),
            (
                "/placement/conflictingOwnerHostIds",
                serde_json::json!(["remote"]),
            ),
        ] {
            let mut invalid = session.clone();
            *invalid.pointer_mut(pointer).unwrap() = value;
            assert!(!local_terminal_allowed(
                "local", &host, &invalid, "selected"
            ));
        }
        let mut read_only = host.clone();
        read_only["pairing"]["readOnly"] = serde_json::json!(true);
        assert!(!local_terminal_allowed(
            "local", &read_only, &session, "selected"
        ));
        let mut no_terminal = host.clone();
        no_terminal["pairing"]["terminalPermission"] = serde_json::json!(false);
        assert!(!local_terminal_allowed(
            "local",
            &no_terminal,
            &session,
            "selected"
        ));
        assert!(!local_terminal_allowed("local", &host, &session, "unknown"));
    }
    #[test]
    fn bounds_must_be_finite_and_inside_the_web_viewport() {
        let valid = TerminalBounds {
            x: 280.0,
            y: 96.0,
            width: 1000.0,
            height: 700.0,
            viewport_width: 1440.0,
            viewport_height: 960.0,
        };
        assert!(valid.validate().is_ok());
        for invalid in [
            TerminalBounds { x: -1.0, ..valid },
            TerminalBounds {
                width: f64::NAN,
                ..valid
            },
            TerminalBounds {
                height: 1000.0,
                ..valid
            },
            TerminalBounds {
                viewport_width: 0.0,
                ..valid
            },
        ] {
            assert!(invalid.validate().is_err());
        }
        let exclusion = TerminalExclusion {
            x: 300.0,
            y: 120.0,
            width: 100.0,
            height: 32.0,
            corner_radius: 16.0,
        };
        assert!(validate_exclusions(&[exclusion], Some(valid)).is_ok());
        assert!(validate_exclusions(
            &[TerminalExclusion {
                x: -20.0,
                ..exclusion
            }],
            Some(valid)
        )
        .is_ok());
        assert!(validate_exclusions(&[exclusion], None).is_err());
        assert!(validate_exclusions(&[exclusion; 33], Some(valid)).is_err());
        for invalid in [
            TerminalExclusion {
                x: f64::INFINITY,
                ..exclusion
            },
            TerminalExclusion {
                y: 960.0,
                ..exclusion
            },
            TerminalExclusion {
                corner_radius: f64::NAN,
                ..exclusion
            },
            TerminalExclusion {
                corner_radius: -1.0,
                ..exclusion
            },
            TerminalExclusion {
                corner_radius: 17.0,
                ..exclusion
            },
        ] {
            assert!(validate_exclusions(&[invalid], Some(valid)).is_err());
        }
    }
}
