#[cfg(target_os = "macos")]
extern "C" {
    fn ac_write_clipboard(bytes: *const u8, length: usize) -> bool;
}

#[tauri::command]
pub fn desktop_write_clipboard(text: String) -> Result<(), String> {
    if text.len() > 1024 * 1024 {
        return Err("Clipboard text is too large".into());
    }
    #[cfg(target_os = "macos")]
    {
        if unsafe { ac_write_clipboard(text.as_ptr(), text.len()) } {
            Ok(())
        } else {
            Err("Could not write to the macOS clipboard".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    Err("Native clipboard writes are not available on this platform".into())
}
