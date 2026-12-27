use std::ffi::{c_char, CStr, CString};
use tauri::Emitter;

extern "C" {
    fn ac_speech_voices() -> *mut c_char;
    fn ac_speech_free(value: *mut c_char);
    fn ac_speech_speak(
        id: *const c_char,
        text: *const c_char,
        voice: *const c_char,
        rate: f64,
        volume: f64,
    ) -> bool;
    fn ac_speech_control(id: *const c_char, action: *const c_char) -> bool;
}

#[no_mangle]
pub unsafe extern "C" fn ac_speech_event(identifier: *const c_char, kind: *const c_char) {
    if identifier.is_null() || kind.is_null() {
        return;
    }
    if let Some(app) = crate::APPLICATION.get() {
        let _ = app.emit_to("main", "desktop:speech", serde_json::json!({
            "id": CStr::from_ptr(identifier).to_string_lossy(), "kind": CStr::from_ptr(kind).to_string_lossy()
        }));
    }
}

#[tauri::command]
pub async fn desktop_speech_voices(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || unsafe {
        let raw = ac_speech_voices();
        let value = if raw.is_null() {
            Err("Apple speech voices unavailable".to_string())
        } else {
            let result = serde_json::from_str(&CStr::from_ptr(raw).to_string_lossy())
                .map_err(|e| e.to_string());
            ac_speech_free(raw);
            result
        };
        let _ = send.send(value);
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || receive.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desktop_speech_speak(
    app: tauri::AppHandle,
    id: String,
    text: String,
    voice: String,
    rate: f64,
    volume: f64,
) -> Result<(), String> {
    if !crate::valid_session_id(&id)
        || text.is_empty()
        || text.len() > 32_768
        || voice.len() > 512
        || !rate.is_finite()
        || !(0.5..=2.0).contains(&rate)
        || !volume.is_finite()
        || !(0.0..=1.0).contains(&volume)
    {
        return Err("Invalid speech request".into());
    }
    let id = CString::new(id).map_err(|_| "Invalid speech identifier")?;
    let text = CString::new(text).map_err(|_| "Invalid speech text")?;
    let voice = CString::new(voice).map_err(|_| "Invalid voice")?;
    crate::native_action(
        app,
        move || unsafe {
            ac_speech_speak(id.as_ptr(), text.as_ptr(), voice.as_ptr(), rate, volume)
        },
        "This Apple voice is unavailable. Choose a different voice in Settings.",
    )
    .await
}

#[tauri::command]
pub async fn desktop_speech_control(
    app: tauri::AppHandle,
    id: String,
    action: String,
) -> Result<(), String> {
    if !crate::valid_session_id(&id) || !["pause", "resume", "cancel"].contains(&action.as_str()) {
        return Err("Invalid speech control".into());
    }
    let id = CString::new(id).map_err(|_| "Invalid identifier")?;
    let action = CString::new(action).map_err(|_| "Invalid action")?;
    crate::native_action(
        app,
        move || unsafe { ac_speech_control(id.as_ptr(), action.as_ptr()) },
        "Apple speech control failed",
    )
    .await
}
