//! Presentation assets only: callers choose a backend/voice, never a URL or filesystem path.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, SystemTime},
};
use tauri::{Emitter, Manager};

#[derive(Deserialize)]
struct Manifest {
    model: String,
    revision: String,
    files: Vec<Asset>,
}
#[derive(Deserialize)]
struct Asset {
    path: String,
    size: u64,
    sha256: String,
}
static DOWNLOAD: Mutex<()> = Mutex::new(());
static VERIFIED: OnceLock<Mutex<HashMap<PathBuf, (u64, SystemTime)>>> = OnceLock::new();
fn verified() -> &'static Mutex<HashMap<PathBuf, (u64, SystemTime)>> {
    VERIFIED.get_or_init(|| Mutex::new(HashMap::new()))
}
fn remember(path: &Path) {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if let (Ok(modified), Ok(mut entries)) = (meta.modified(), verified().lock()) {
            entries.insert(path.to_path_buf(), (meta.len(), modified));
        }
    }
}
fn manifest() -> &'static Manifest {
    static VALUE: OnceLock<Manifest> = OnceLock::new();
    VALUE.get_or_init(|| {
        serde_json::from_str(include_str!("../kokoro-manifest.json"))
            .expect("Invalid bundled Kokoro manifest")
    })
}
fn whisper_manifest() -> &'static Manifest {
    static VALUE: OnceLock<Manifest> = OnceLock::new();
    VALUE.get_or_init(|| serde_json::from_str(include_str!("../whisper-manifest.json")).expect("Invalid bundled Whisper manifest"))
}
fn whisper_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("speech/whisper").join(&whisper_manifest().revision))
}
fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("speech/kokoro")
        .join(&manifest().revision))
}
fn selected(device: &str, voice: &str) -> Result<Vec<&'static Asset>, String> {
    let weights = match device {
        "webgpu" => "onnx/model.onnx",
        "wasm" => "onnx/model_quantized.onnx",
        _ => return Err("Unknown Kokoro backend".into()),
    };
    let voice = format!("voices/{voice}.bin");
    if !manifest().files.iter().any(|a| a.path == voice) {
        return Err("Unknown Kokoro voice".into());
    }
    Ok(manifest()
        .files
        .iter()
        .filter(|a| {
            [
                "config.json",
                "tokenizer.json",
                "tokenizer_config.json",
                weights,
                &voice,
            ]
            .contains(&a.path.as_str())
        })
        .collect())
}
fn valid(path: &Path, asset: &Asset) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() != asset.size {
        return false;
    }
    // Reuse this process's verification while a file is unchanged. Cold launches
    // still verify hashes; reading a model or selecting a voice must not hash it again.
    if let (Ok(modified), Ok(entries)) = (meta.modified(), verified().lock()) {
        if entries.get(path) == Some(&(meta.len(), modified)) {
            return true;
        }
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => digest.update(&buffer[..n]),
            Err(_) => return false,
        }
    }
    let matches = format!("{:x}", digest.finalize()) == asset.sha256;
    if matches {
        remember(path);
    }
    matches
}
fn download(root: &Path, asset: &Asset, model: &Manifest, progress: impl Fn(u64)) -> Result<(), String> {
    let path = root.join(&asset.path);
    if valid(&path, asset) {
        progress(asset.size);
        return Ok(());
    }
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let temporary = path.with_extension("partial");
    let result = (|| {
        let client = reqwest::blocking::Client::builder()
            .https_only(true)
            .connect_timeout(Duration::from_secs(20))
            .timeout(Duration::from_secs(900))
            .build()
            .map_err(|e| e.to_string())?;
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            model.model,
            model.revision,
            asset.path
        );
        let mut response = client
            .get(url)
            .send()
            .and_then(|r| r.error_for_status())
            .map_err(|e| format!("Kokoro download failed: {e}"))?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        let mut buffer = [0u8; 65536];
        let mut total = 0;
        let mut digest = Sha256::new();
        let mut last = Instant::now();
        loop {
            let count = response.read(&mut buffer).map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            total += count as u64;
            if total > asset.size {
                return Err("Kokoro download exceeds its expected size".into());
            }
            digest.update(&buffer[..count]);
            file.write_all(&buffer[..count])
                .map_err(|e| e.to_string())?;
            if last.elapsed() > Duration::from_millis(200) {
                progress(total);
                last = Instant::now();
            }
        }
        if total != asset.size || format!("{:x}", digest.finalize()) != asset.sha256 {
            return Err(
                "Kokoro download failed integrity verification. Try downloading again.".into(),
            );
        }
        file.sync_all().map_err(|e| e.to_string())?;
        fs::rename(&temporary, &path).map_err(|e| e.to_string())?;
        remember(&path);
        progress(total);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[tauri::command]
pub async fn desktop_kokoro_prepare(
    app: tauri::AppHandle,
    device: String,
    voice: String,
) -> Result<(), String> {
    // Resolve the allowlist before touching disk or the network.
    let assets = selected(&device, &voice)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = DOWNLOAD.lock().map_err(|_| "Kokoro download lock failed")?;
        let root = root(&app)?;
        let total: u64 = assets.iter().map(|a| a.size).sum();
        let mut completed = 0;
        for asset in assets {
            download(&root, asset, manifest(), |loaded| {
                let _ = app.emit_to(
                    "main",
                    "desktop:kokoro-progress",
                    serde_json::json!({ "loaded": completed + loaded, "total": total }),
                );
            })?;
            completed += asset.size;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn desktop_whisper_prepare(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = DOWNLOAD.lock().map_err(|_| "Speech download lock failed")?;
        let root = whisper_root(&app)?;
        let total: u64 = whisper_manifest().files.iter().map(|a| a.size).sum();
        let mut completed = 0;
        for asset in &whisper_manifest().files {
            download(&root, asset, whisper_manifest(), |loaded| { let _ = app.emit_to("main", "desktop:whisper-progress", serde_json::json!({ "loaded": completed + loaded, "total": total })); })?;
            completed += asset.size;
        }
        Ok(())
    }).await.map_err(|e| e.to_string())?
}
/// This scheme exposes only pinned model assets to the main window's exact control origin.
pub fn response(
    app: &tauri::AppHandle,
    label: &str,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let origin = app.state::<crate::DesktopState>().config.origin();
    let allowed = label == "main"
        && request
            .headers()
            .get("origin")
            .and_then(|v| v.to_str().ok())
            == Some(origin.as_str());
    let whisper = request.uri().path().starts_with(&format!("/model/{}/", whisper_manifest().model));
    let model = if whisper { whisper_manifest() } else { manifest() };
    let prefix = format!("/model/{}/", model.model);
    let asset = request
        .uri()
        .path()
        .strip_prefix(&prefix)
        .and_then(|name| model.files.iter().find(|a| a.path == name));
    let result =
        if !allowed || request.method() != "GET" || request.uri().host() != Some("localhost") {
            Err(403)
        } else if let Some(asset) = asset {
            (if whisper { whisper_root(app) } else { root(app) })
                .ok()
                .map(|r| r.join(&asset.path))
                .filter(|p| valid(p, asset))
                .and_then(|p| fs::read(p).ok())
                .ok_or(404)
        } else {
            Err(404)
        };
    let (status, body) = match result {
        Ok(bytes) => (200, bytes),
        Err(code) => (code, Vec::new()),
    };
    tauri::http::Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", origin)
        .header(
            "Content-Type",
            if request.uri().path().ends_with(".json") {
                "application/json"
            } else {
                "application/octet-stream"
            },
        )
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("Valid model response")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_pinned_backends_and_voices_are_downloadable() {
        assert_eq!(selected("wasm", "af_heart").unwrap().len(), 5);
        assert!(selected("webgpu", "af_heart")
            .unwrap()
            .iter()
            .any(|a| a.path == "onnx/model.onnx"));
        for voice in ["../../secret", "https://example.com", "af_missing"] {
            assert!(selected("wasm", voice).is_err());
        }
        assert!(selected("cpu", "af_heart").is_err());
    }
    #[test]
    fn damaged_or_partial_files_are_not_reused() {
        let path = std::env::temp_dir().join(format!("kokoro-integrity-{}", std::process::id()));
        let asset = Asset {
            path: "sample".into(),
            size: 3,
            sha256: format!("{:x}", Sha256::digest(b"abc")),
        };
        fs::write(&path, b"abc").unwrap();
        assert!(valid(&path, &asset));
        fs::write(&path, b"abd").unwrap();
        assert!(!valid(&path, &asset));
        fs::write(&path, b"ab").unwrap();
        assert!(!valid(&path, &asset));
        fs::remove_file(path).unwrap();
    }
}
