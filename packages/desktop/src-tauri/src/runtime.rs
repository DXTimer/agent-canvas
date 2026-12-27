use crate::config::{DesktopConfig, DesktopStatus, RuntimeManifest};
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Component, Path},
    time::Duration,
};

pub fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())
}

pub fn status(config: &DesktopConfig) -> DesktopStatus {
    if config.is_development() {
        return crate::development::status(config);
    }
    let base = DesktopStatus {
        development: false,
        phase: "stopped",
        message: "Start the local Agent Canvas runtime to open your workspace.".into(),
        control_url: config.origin(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        runtime_version: manifest(&config.install_dir.join("current"))
            .ok()
            .map(|value| value.version),
        can_initialize: true,
        updates_available: cfg!(has_sparkle),
        update_message: fs::read_to_string(config.install_dir.join("desktop-update-message")).ok(),
    };
    let Ok(client) = client() else {
        return base;
    };
    let healthy = client
        .get(config.health_url())
        .send()
        .is_ok_and(|response| response.status().is_success());
    if !healthy {
        if let Ok(bytes) = fs::read(config.install_dir.join("supervisor-state.json")) {
            if let Ok(owner) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                let daemon_alive = owner["daemonPID"]
                    .as_i64()
                    .is_some_and(|pid| process_exists(pid));
                let supervisor_starting =
                    owner["supervisorPID"].as_i64().is_some_and(process_exists)
                        && owner["state"]
                            .as_str()
                            .is_some_and(|state| state != "Stopped");
                if daemon_alive || supervisor_starting {
                    return DesktopStatus { phase: "starting", can_initialize: false,
                    message: "The existing supervisor is starting or recovering the daemon. Wait, then retry; open the logs if recovery does not finish.".into(), ..base };
                }
            }
        }
        return base;
    }
    let contract = client
        .get(format!("{}/desktop-runtime.json", config.origin()))
        .send()
        .ok()
        .filter(|response| response.status().is_success())
        .and_then(|response| response.json::<RuntimeManifest>().ok());
    match contract {
        Some(manifest) if manifest.protocol == 1 && (manifest.version == env!("CARGO_PKG_VERSION") ||
            fs::read_to_string(config.install_dir.join("desktop-rollback-version")).is_ok_and(|version| version == manifest.version)) => DesktopStatus {
            phase: "ready", message: "Your workspace is ready.".into(),
            runtime_version: Some(manifest.version), can_initialize: false, ..base
        },
        Some(manifest) if manifest.protocol == 1 => DesktopStatus {
            phase: "incompatible", can_initialize: config.install_dir.join("desktop-managed.json").exists(),
            message: "The desktop and runtime versions differ. Finish or stop local work, then activate the bundled runtime.".into(),
            runtime_version: Some(manifest.version), ..base
        },
        _ => DesktopStatus {
            phase: "incompatible", can_initialize: false,
            message: "The running daemon does not include a compatible desktop interface. Finish local work, quit the legacy Agent Canvas Host, and retry to adopt its installation. No second daemon has been started.".into(),
            ..base
        },
    }
}

/// A stopped legacy owner must also unregister its own login startup before
/// adoption. The enclosing desktop cannot unregister another app's main service.
pub fn ensure_legacy_login_disabled(config: &DesktopConfig) -> Result<(), String> {
    if config.install_dir.join("desktop-managed.json").exists() {
        return Ok(());
    }
    let state = config.install_dir.join("host-app-state.json");
    if state.exists() {
        let owner: serde_json::Value = serde_json::from_slice(
            &fs::read(state).map_err(|error| error.to_string())?,
        ).map_err(|_| "The previous Host's login state could not be read. Open Agent Canvas Host, disable Launch at Login, and quit it before retrying.")?;
        if owner["launchAtLoginEnabled"] == true || owner["loginItemStatus"] == "Requires approval"
        {
            return Err("The previous Agent Canvas Host still has login startup registered. Open the standalone Host, disable Launch at Login, then quit it and retry. Your installation and data have not been changed.".into());
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = Path::new(&home);
        // Isolated test installations must not alter the standard installation.
        if config.install_dir == home.join(".agent-canvas/daemon")
            && home
                .join("Library/LaunchAgents/com.agent-canvas.daemon.plist")
                .exists()
        {
            return Err("A legacy Agent Canvas LaunchAgent is still installed. Finish local work and remove its login registration before retrying. See the desktop migration guide; no competing supervisor has been started.".into());
        }
    }
    Ok(())
}

pub fn checked_relative(name: &str) -> Result<&Path, String> {
    let path = Path::new(name);
    if name.is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(format!("Invalid runtime resource: {name}"));
    }
    Ok(path)
}

fn process_exists(pid: i64) -> bool {
    pid > 1
        && std::process::Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
}

fn daemon_pid(config: &DesktopConfig) -> Option<i64> {
    fs::read(config.install_dir.join("supervisor-state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|owner| owner["daemonPID"].as_i64())
}

fn fully_stopped(config: &DesktopConfig, previous_pid: Option<i64>) -> bool {
    !previous_pid.is_some_and(process_exists) && status(config).phase == "stopped"
}

pub fn manifest(directory: &Path) -> Result<RuntimeManifest, String> {
    let value: RuntimeManifest = serde_json::from_slice(
        &fs::read(directory.join("manifest.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    if value.protocol != 1
        || value.release_id.is_empty()
        || value.release_id.starts_with('.')
        || !value
            .release_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
    {
        return Err("Unsupported runtime manifest".into());
    }
    for required in [
        "bin/agent-canvas-daemon",
        "bin/agent-canvas",
        "bin/rmux",
        "control/index.html",
        "control/desktop-runtime.json",
    ] {
        if !value.files.contains_key(required) {
            return Err(format!("Runtime is missing {required}"));
        }
    }
    Ok(value)
}

/** Stage immutable binaries. Never overwrite a live runtime or user data. */
pub fn install(config: &DesktopConfig, source: &Path) -> Result<(), String> {
    let manifest = manifest(source)?;
    fs::create_dir_all(&config.install_dir).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(config.install_dir.join("desktop-install.lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock_exclusive()
        .map_err(|_| "Another runtime installation is in progress")?;
    if status(config).phase != "stopped" {
        return Err("Stop the existing runtime before installing an update.".into());
    }
    ensure_legacy_login_disabled(config)?;
    let staging = config
        .install_dir
        .join(format!("releases/.desktop-{}", std::process::id()));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        for (name, expected) in &manifest.files {
            let relative = checked_relative(name)?;
            let from = source.join(relative);
            if !from
                .canonicalize()
                .map_err(|e| e.to_string())?
                .starts_with(source.canonicalize().map_err(|e| e.to_string())?)
                || fs::symlink_metadata(&from)
                    .map_err(|e| e.to_string())?
                    .file_type()
                    .is_symlink()
            {
                return Err(format!("Runtime file cannot be a symlink: {name}"));
            }
            let bytes = fs::read(&from).map_err(|e| e.to_string())?;
            if format!("{:x}", Sha256::digest(&bytes)) != *expected {
                return Err(format!("Runtime checksum failed: {name}"));
            }
            let to = staging.join(relative);
            fs::create_dir_all(to.parent().ok_or("Invalid runtime path")?)
                .map_err(|e| e.to_string())?;
            fs::write(&to, bytes).map_err(|e| e.to_string())?;
            fs::set_permissions(
                &to,
                fs::metadata(&from)
                    .map_err(|e| e.to_string())?
                    .permissions(),
            )
            .map_err(|e| e.to_string())?;
        }
        fs::write(
            staging.join("manifest.json"),
            serde_json::to_vec(&manifest).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        let release = config
            .install_dir
            .join("releases")
            .join(&manifest.release_id);
        if release.exists() {
            for (name, expected) in &manifest.files {
                let bytes =
                    fs::read(release.join(checked_relative(name)?)).map_err(|e| e.to_string())?;
                if format!("{:x}", Sha256::digest(bytes)) != *expected {
                    return Err("An installed release has different contents. Increment the product version before replacing it.".into());
                }
            }
        } else {
            fs::rename(&staging, &release).map_err(|e| e.to_string())?;
        }
        // Validate the complete candidate before taking a migration snapshot.
        // Preserve the original installation, credentials and configuration.
        if config.install_dir.join("run-daemon.sh").exists()
            && !config.install_dir.join("desktop-managed.json").exists()
        {
            fs::copy(
                config.install_dir.join("run-daemon.sh"),
                config.install_dir.join("legacy-run-daemon.sh"),
            )
            .map_err(|e| e.to_string())?;
            backup(config)?;
        }
        // Fresh installs and legacy adoption use the same admission barrier as
        // updates. The new daemon cannot launch work before health is verified.
        private_write(
            &config.install_dir.join("desktop-maintenance"),
            b"activation\n",
            false,
        )?;
        let current = config.install_dir.join("current");
        if current.exists() {
            let previous =
                fs::read_link(&current).map_err(|_| "Current runtime is not a managed symlink")?;
            atomic_symlink(&previous, &config.install_dir.join("previous"))?;
        }
        atomic_symlink(&release, &current)?;
        if !config.install_dir.join("daemon.env").exists() {
            private_write(&config.install_dir.join("daemon.env"), format!(
                "AGENT_CANVAS_DAEMON_HOST=127.0.0.1\nAGENT_CANVAS_DAEMON_PORT={}\nAGENT_CANVAS_TERMINAL_BACKEND=rmux\nAGENT_CANVAS_CLAUDE_AUTH_MODE=default\n", config.port
            ).as_bytes(), false)?;
        }
        private_write(
            &config.install_dir.join("run-daemon.sh"),
            RUNNER.as_bytes(),
            true,
        )?;
        private_write(
            &config.install_dir.join("desktop-managed.json"),
            serde_json::to_vec(&manifest)
                .map_err(|e| e.to_string())?
                .as_slice(),
            false,
        )?;
        let _ = fs::remove_file(config.install_dir.join("desktop-rollback-version"));
        Ok(())
    })();
    if staging.exists() {
        let _ = fs::remove_dir_all(staging);
    }
    result
}

pub fn atomic_symlink(target: &Path, destination: &Path) -> Result<(), String> {
    let temporary = destination.with_extension(format!("tmp-{}", std::process::id()));
    if temporary.symlink_metadata().is_ok() {
        fs::remove_file(&temporary).map_err(|e| e.to_string())?;
    }
    std::os::unix::fs::symlink(target, &temporary).map_err(|e| e.to_string())?;
    fs::rename(temporary, destination).map_err(|e| e.to_string())
}

pub fn private_write(path: &Path, contents: &[u8], executable: bool) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    let temporary = path.with_extension(format!("tmp-{}", std::process::id()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(if executable { 0o700 } else { 0o600 })
        .open(&temporary)
        .map_err(|e| e.to_string())?;
    file.write_all(contents)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())?;
    fs::rename(temporary, path).map_err(|e| e.to_string())
}

const RUNNER: &str = r#"#!/bin/sh
set -eu
install_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
set -a
. "$install_dir/daemon.env"
if [ -f "$install_dir/secrets.env" ]; then . "$install_dir/secrets.env"; fi
set +a
export PATH="$install_dir/current/bin:$HOME/.local/bin:$HOME/.cargo/bin:${PATH:-/usr/bin:/bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export AGENT_CANVAS_DATA_DIR="${AGENT_CANVAS_DATA_DIR:-$install_dir/data}"
export AGENT_CANVAS_CONTROL_DIR="$install_dir/current/control"

export AGENT_CANVAS_DESKTOP_MAINTENANCE_FILE="$install_dir/desktop-maintenance"
# Match the existing installer: inherited GUI launch metadata changes Claude's
# credential-storage selection and must not cross the daemon boundary.
unset __CFBundleIdentifier XPC_SERVICE_NAME XPC_FLAGS
cd "$install_dir/current"
exec "$install_dir/current/bin/agent-canvas-daemon"
"#;

pub fn supervisor_request(config: &DesktopConfig, mode: &str) -> Result<(), String> {
    let id = format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    private_write(
        &config.install_dir.join("desktop-supervisor.json"),
        serde_json::to_vec(&serde_json::json!({"id": id, "mode": mode}))
            .map_err(|e| e.to_string())?
            .as_slice(),
        false,
    )?;
    let deadline = std::time::Instant::now() + Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        if let Ok(bytes) = fs::read(config.install_dir.join("desktop-supervisor-result.json")) {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                if value["id"] == id {
                    return match value["error"].as_str() {
                        Some(error) => Err(error.into()),
                        None => Ok(()),
                    };
                }
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err("The embedded supervisor did not respond. Open Agent Canvas Host and retry.".into())
}

fn data_directory(config: &DesktopConfig) -> Result<std::path::PathBuf, String> {
    let environment = fs::read_to_string(config.install_dir.join("daemon.env")).unwrap_or_default();
    let path = environment
        .lines()
        .find_map(|line| line.strip_prefix("AGENT_CANVAS_DATA_DIR="))
        .map(|value| std::path::PathBuf::from(value.trim_matches(['\'', '"'])))
        .unwrap_or_else(|| config.install_dir.join("data"));
    if !path.is_absolute()
        || config.install_dir.starts_with(&path)
        || path.parent().is_none()
        || path.to_string_lossy().contains('$')
    {
        return Err(
            "The configured data directory must be an absolute path before desktop migration."
                .into(),
        );
    }
    Ok(path)
}

fn copy_directory(from: &Path, to: &Path) -> Result<(), String> {
    let result = std::process::Command::new("/usr/bin/ditto")
        .arg(from)
        .arg(to)
        .status()
        .map_err(|e| e.to_string())?;
    if result.success() {
        Ok(())
    } else {
        Err("The data backup could not be copied. The previous runtime has been retained.".into())
    }
}

pub fn backup(config: &DesktopConfig) -> Result<(), String> {
    if status(config).phase != "stopped" {
        return Err("Data backup requires a stopped daemon.".into());
    }
    let transaction = config.install_dir.join("desktop-transaction.json");
    if transaction.exists() {
        if config.install_dir.join("desktop-maintenance").exists() {
            return Ok(());
        }
        // A previous attempt without an admission barrier may have resumed
        // normal work. Never roll back to its now-stale data snapshot.
        fs::remove_file(transaction).map_err(|e| e.to_string())?;
    }
    let data = data_directory(config)?;
    let identifier = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let destination = config
        .install_dir
        .join("backups")
        .join(format!("desktop-{identifier}"));
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(&destination).map_err(|e| e.to_string())?;
    fs::set_permissions(
        config.install_dir.join("backups"),
        fs::Permissions::from_mode(0o700),
    )
    .map_err(|e| e.to_string())?;
    fs::set_permissions(&destination, fs::Permissions::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    if data.exists() {
        copy_directory(&data, &destination)?;
    }
    private_write(
        &config.install_dir.join("desktop-transaction.json"),
        serde_json::to_vec(&serde_json::json!({
            "data": data, "backup": destination, "hadData": data.exists(),
            "previous": fs::read_link(config.install_dir.join("current")).ok(),
            "legacy": !config.install_dir.join("desktop-managed.json").exists(),
        }))
        .map_err(|e| e.to_string())?
        .as_slice(),
        false,
    )
}

/// Called by Sparkle off the main thread; returns false while work is active.
pub fn prepare_update(config: &DesktopConfig) -> Result<(), String> {
    if !config.install_dir.join("desktop-managed.json").exists() {
        return Err("Complete desktop migration before updating.".into());
    }
    if config.install_dir.join("desktop-transaction.json").exists()
        && status(config).phase == "stopped"
    {
        return Ok(());
    }
    private_write(
        &config.install_dir.join("desktop-maintenance"),
        b"update\n",
        false,
    )?;
    let mut paused = false;
    let result = (|| {
        let readiness: serde_json::Value = client()?
            .get(format!("{}/api/desktop/update-readiness", config.origin()))
            .send()
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .json()
            .map_err(|e| e.to_string())?;
        if readiness["protocol"] != 1
            || readiness["ready"] != true
            || readiness["maintenance"] != true
        {
            return Err(
                "Finish or stop local sessions and workflows before installing the update.".into(),
            );
        }
        let previous_pid = daemon_pid(config);
        supervisor_request(config, "pause")?;
        paused = true;
        for _ in 0..60 {
            if fully_stopped(config, previous_pid) {
                backup(config)?;
                return supervisor_request(config, "shutdown");
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Err("The owning supervisor has not stopped the daemon.".into())
    })();
    if result.is_err() {
        // No runtime has been activated yet. A resumed daemon invalidates the
        // snapshot, so a later attempt must take a new backup.
        let _ = finish_activation(config);
        if paused {
            let _ = supervisor_request(config, "run");
        }
    }
    result
}

pub fn finish_activation(config: &DesktopConfig) -> Result<(), String> {
    for name in [
        "desktop-maintenance",
        "desktop-transaction.json",
        "desktop-update-message",
    ] {
        let path = config.install_dir.join(name);
        if path.exists() {
            fs::remove_file(path).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn restore_previous_runtime(
    config: &DesktopConfig,
    transaction: &serde_json::Value,
) -> Result<bool, String> {
    let legacy = transaction["legacy"] == true;
    let previous = transaction["previous"].as_str().map(|value| {
        let path = Path::new(value);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            config.install_dir.join(path)
        }
    });
    if legacy {
        let runner = config.install_dir.join("legacy-run-daemon.sh");
        if !runner.is_file() {
            return Err(
                "The original runner is missing. Open logs to repair this installation.".into(),
            );
        }
        if let Some(previous) = &previous {
            if !previous.is_dir() {
                return Err(
                    "The original runtime is missing. Open logs to repair this installation."
                        .into(),
                );
            }
            atomic_symlink(previous, &config.install_dir.join("current"))?;
        } else if config
            .install_dir
            .join("current")
            .symlink_metadata()
            .is_ok()
        {
            fs::remove_file(config.install_dir.join("current")).map_err(|e| e.to_string())?;
        }
        fs::copy(runner, config.install_dir.join("run-daemon.sh")).map_err(|e| e.to_string())?;
        for name in ["desktop-managed.json", "desktop-rollback-version"] {
            let path = config.install_dir.join(name);
            if path.exists() {
                fs::remove_file(path).map_err(|e| e.to_string())?;
            }
        }
    } else {
        let previous =
            previous.ok_or("No previous runtime exists. Open logs to repair this installation.")?;
        let previous_manifest = manifest(&previous)?;
        atomic_symlink(&previous, &config.install_dir.join("current"))?;
        private_write(
            &config.install_dir.join("desktop-rollback-version"),
            previous_manifest.version.as_bytes(),
            false,
        )?;
    }
    Ok(legacy)
}

pub fn rollback(config: &DesktopConfig) -> Result<(), String> {
    let previous_pid = daemon_pid(config);
    supervisor_request(config, "pause")?;
    for _ in 0..60 {
        if fully_stopped(config, previous_pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    if !fully_stopped(config, previous_pid) {
        return Err("Cannot restore data while the daemon is running.".into());
    }
    let transaction: serde_json::Value = serde_json::from_slice(
        &fs::read(config.install_dir.join("desktop-transaction.json"))
            .map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let data = data_directory(config)?;
    if transaction["data"].as_str() != data.to_str() {
        return Err(
            "The data directory changed during the update. Automatic restore was stopped.".into(),
        );
    }
    let backup_path = Path::new(
        transaction["backup"]
            .as_str()
            .ok_or("Missing backup path")?,
    );
    if !backup_path.starts_with(config.install_dir.join("backups")) {
        return Err("Invalid backup path".into());
    }
    let legacy = restore_previous_runtime(config, &transaction)?;
    if data.exists() {
        // Keep quarantine on the same volume as custom data directories.
        let quarantine = data.with_file_name(format!(
            "{}-failed-activation-{}",
            data.file_name()
                .ok_or("Invalid data directory")?
                .to_string_lossy(),
            std::process::id()
        ));
        fs::rename(&data, quarantine).map_err(|e| e.to_string())?;
    }
    if transaction["hadData"] == true {
        copy_directory(backup_path, &data)?;
    }
    supervisor_request(config, "run")?;
    let deadline = std::time::Instant::now() + Duration::from_secs(150);
    while std::time::Instant::now() < deadline {
        let healthy = if legacy {
            // A pre-desktop daemon has no control manifest. Its own health
            // contract proves the original runtime/data pair is running again;
            // the desktop remains on its recovery screen.
            client()?
                .get(config.health_url())
                .send()
                .is_ok_and(|response| response.status().is_success())
        } else {
            status(config).phase == "ready"
        };
        if healthy {
            return finish_activation(config);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    Err(
        "The previous runtime and data were restored, but health has not recovered. Open the logs."
            .into(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::BTreeMap, net::TcpListener, path::PathBuf};

    struct Fixture {
        root: PathBuf,
        config: DesktopConfig,
        source: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            static NEXT_FIXTURE: std::sync::atomic::AtomicU64 =
                std::sync::atomic::AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "agent-canvas-runtime-test-{}-{}-{}",
                std::process::id(),
                NEXT_FIXTURE.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            let source = root.join("bundle");
            fs::create_dir_all(&source).unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let config = DesktopConfig {
                install_dir: root.join("installation"),
                port: listener.local_addr().unwrap().port(),
                development_origin: None,
            };
            let mut files = BTreeMap::new();
            for name in [
                "bin/agent-canvas-daemon",
                "bin/agent-canvas",
                "bin/rmux",
                "control/index.html",
                "control/desktop-runtime.json",
            ] {
                let path = source.join(name);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, name).unwrap();
                files.insert(
                    name.to_string(),
                    format!("{:x}", Sha256::digest(name.as_bytes())),
                );
            }
            let value = RuntimeManifest {
                protocol: 1,
                version: "1.0.0".into(),
                release_id: "desktop-1.0.0".into(),
                files,
            };
            fs::write(
                source.join("manifest.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
            Self {
                root,
                config,
                source,
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn resources_cannot_escape_the_release() {
        for name in ["", "../secret", "/etc/passwd", "bin/../../secret", "./file"] {
            assert!(checked_relative(name).is_err(), "{name}");
        }
        assert!(checked_relative("control/assets/main.js").is_ok());
    }

    #[test]
    fn invalid_bundle_never_activates_or_overwrites_data() {
        let f = Fixture::new();
        fs::create_dir_all(f.config.install_dir.join("data")).unwrap();
        fs::write(f.config.install_dir.join("data/identity"), b"retained").unwrap();
        fs::write(f.source.join("bin/rmux"), b"tampered").unwrap();
        assert!(install(&f.config, &f.source)
            .unwrap_err()
            .contains("checksum"));
        assert!(!f.config.install_dir.join("current").exists());
        assert_eq!(
            fs::read(f.config.install_dir.join("data/identity")).unwrap(),
            b"retained"
        );
    }

    #[test]
    fn adoption_preserves_configuration_identity_and_private_backup() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        fs::create_dir_all(f.config.install_dir.join("data")).unwrap();
        fs::write(f.config.install_dir.join("data/identity"), b"retained").unwrap();
        fs::write(
            f.config.install_dir.join("daemon.env"),
            b"CUSTOM_SETTING=retained\n",
        )
        .unwrap();
        fs::write(
            f.config.install_dir.join("secrets.env"),
            b"TEST_SENTINEL=retained\n",
        )
        .unwrap();
        fs::write(f.config.install_dir.join("run-daemon.sh"), b"legacy runner").unwrap();
        install(&f.config, &f.source).unwrap();
        assert_eq!(
            fs::read(f.config.install_dir.join("legacy-run-daemon.sh")).unwrap(),
            b"legacy runner"
        );
        assert_eq!(
            fs::read(f.config.install_dir.join("daemon.env")).unwrap(),
            b"CUSTOM_SETTING=retained\n"
        );
        assert_eq!(
            fs::read(f.config.install_dir.join("secrets.env")).unwrap(),
            b"TEST_SENTINEL=retained\n"
        );
        let transaction: serde_json::Value = serde_json::from_slice(
            &fs::read(f.config.install_dir.join("desktop-transaction.json")).unwrap(),
        )
        .unwrap();
        let backup = Path::new(transaction["backup"].as_str().unwrap());
        assert_eq!(fs::read(backup.join("identity")).unwrap(), b"retained");
        assert_eq!(
            fs::metadata(backup.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        assert_eq!(
            fs::metadata(f.config.install_dir.join("desktop-transaction.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        assert_eq!(
            fs::read_link(f.config.install_dir.join("current")).unwrap(),
            f.config.install_dir.join("releases/desktop-1.0.0")
        );
    }

    #[test]
    fn adoption_refuses_registered_legacy_login_without_changing_the_installation() {
        let f = Fixture::new();
        fs::create_dir_all(&f.config.install_dir).unwrap();
        fs::write(f.config.install_dir.join("run-daemon.sh"), b"legacy runner").unwrap();
        let state = f.config.install_dir.join("host-app-state.json");
        for value in [
            r#"{"launchAtLoginEnabled":true,"loginItemStatus":"Enabled"}"#,
            r#"{"launchAtLoginEnabled":false,"loginItemStatus":"Requires approval"}"#,
            "invalid state",
        ] {
            fs::write(&state, value).unwrap();
            assert!(install(&f.config, &f.source).is_err());
            assert!(!f.config.install_dir.join("current").exists());
            assert_eq!(
                fs::read(f.config.install_dir.join("run-daemon.sh")).unwrap(),
                b"legacy runner"
            );
        }
        fs::write(
            &state,
            r#"{"launchAtLoginEnabled":false,"loginItemStatus":"Disabled"}"#,
        )
        .unwrap();
        assert!(ensure_legacy_login_disabled(&f.config).is_ok());
    }

    #[test]
    fn legacy_rollback_restores_a_runtime_without_a_desktop_manifest() {
        let f = Fixture::new();
        let previous = f.config.install_dir.join("releases/legacy");
        fs::create_dir_all(&previous).unwrap();
        fs::write(previous.join("agent-canvas-daemon"), b"original executable").unwrap();
        fs::write(
            f.config.install_dir.join("run-daemon.sh"),
            b"original runner",
        )
        .unwrap();
        atomic_symlink(
            Path::new("releases/legacy"),
            &f.config.install_dir.join("current"),
        )
        .unwrap();
        install(&f.config, &f.source).unwrap();
        let transaction = serde_json::from_slice(
            &fs::read(f.config.install_dir.join("desktop-transaction.json")).unwrap(),
        )
        .unwrap();
        assert!(restore_previous_runtime(&f.config, &transaction).unwrap());
        assert_eq!(
            fs::read_link(f.config.install_dir.join("current")).unwrap(),
            previous
        );
        assert_eq!(
            fs::read(f.config.install_dir.join("run-daemon.sh")).unwrap(),
            b"original runner"
        );
        assert!(!f.config.install_dir.join("desktop-managed.json").exists());
    }

    #[test]
    fn a_snapshot_without_maintenance_is_refreshed_before_reuse() {
        let f = Fixture::new();
        let data = f.config.install_dir.join("data");
        fs::create_dir_all(&data).unwrap();
        fs::write(data.join("history"), b"before").unwrap();
        backup(&f.config).unwrap();
        fs::write(data.join("history"), b"new work").unwrap();
        backup(&f.config).unwrap();
        let transaction: serde_json::Value = serde_json::from_slice(
            &fs::read(f.config.install_dir.join("desktop-transaction.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            fs::read(Path::new(transaction["backup"].as_str().unwrap()).join("history")).unwrap(),
            b"new work"
        );
    }

    #[test]
    fn immutable_releases_reject_replacement_and_keep_previous_runtime() {
        let f = Fixture::new();
        install(&f.config, &f.source).unwrap();
        install(&f.config, &f.source).unwrap();
        let mut next = manifest(&f.source).unwrap();
        fs::write(f.source.join("bin/rmux"), b"replacement").unwrap();
        next.files.insert(
            "bin/rmux".into(),
            format!("{:x}", Sha256::digest(b"replacement")),
        );
        fs::write(
            f.source.join("manifest.json"),
            serde_json::to_vec(&next).unwrap(),
        )
        .unwrap();
        assert!(install(&f.config, &f.source)
            .unwrap_err()
            .contains("Increment the product version"));
        next.release_id = "desktop-1.0.1".into();
        next.version = "1.0.1".into();
        fs::write(
            f.source.join("manifest.json"),
            serde_json::to_vec(&next).unwrap(),
        )
        .unwrap();
        install(&f.config, &f.source).unwrap();
        assert_eq!(
            manifest(&f.config.install_dir.join("current"))
                .unwrap()
                .version,
            "1.0.1"
        );
        assert_eq!(
            manifest(&f.config.install_dir.join("previous"))
                .unwrap()
                .version,
            "1.0.0"
        );
    }

    #[test]
    fn source_symlinks_are_rejected() {
        let f = Fixture::new();
        fs::remove_file(f.source.join("bin/rmux")).unwrap();
        std::os::unix::fs::symlink("/etc/hosts", f.source.join("bin/rmux")).unwrap();
        let error = install(&f.config, &f.source).unwrap_err();
        assert!(error.contains("symlink"), "Unexpected rejection: {error}");
        assert!(!f.config.install_dir.join("current").exists());
    }

    #[test]
    fn supervisor_startup_blocks_a_competing_install() {
        let f = Fixture::new();
        fs::create_dir_all(&f.config.install_dir).unwrap();
        fs::write(
            f.config.install_dir.join("supervisor-state.json"),
            serde_json::to_vec(
                &serde_json::json!({"supervisorPID": std::process::id(), "state": "Checking"}),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(status(&f.config).phase, "starting");
        assert!(install(&f.config, &f.source).is_err());
    }

    #[test]
    fn backup_rejects_recursive_data_configuration() {
        let f = Fixture::new();
        fs::create_dir_all(&f.config.install_dir).unwrap();
        fs::write(
            f.config.install_dir.join("daemon.env"),
            format!("AGENT_CANVAS_DATA_DIR={}\n", f.root.display()),
        )
        .unwrap();
        assert!(backup(&f.config).is_err());
    }
}
