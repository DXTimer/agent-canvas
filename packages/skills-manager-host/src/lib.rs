pub mod runtime;
#[allow(dead_code, unused_imports)]
pub mod core {
    include!(concat!(env!("OUT_DIR"), "/core/mod.rs"));
}
#[allow(dead_code, unused_imports)]
pub mod commands {
    include!(concat!(env!("OUT_DIR"), "/commands/mod.rs"));
}
use runtime::Emitter;
use std::path::PathBuf;
pub static HOST_ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
pub fn host_default_root() -> PathBuf {
    HOST_ROOT.get().expect("host root initialized").clone()
}
pub fn host_config_path() -> PathBuf {
    host_default_root().join("repo-config.json")
}
pub fn set_tray_icon_enabled(_app: &runtime::AppHandle, _enabled: bool) -> Result<(), String> {
    Err("Tray settings are managed by Agent Canvas.".into())
}
pub fn refresh_tray_menu<R: runtime::Runtime>(app: &runtime::AppHandle<R>) -> Result<(), String> {
    app.emit("app-files-changed", ()).map_err(|e| e.to_string())
}
pub fn schedule_tray_refresh(app: &runtime::AppHandle) {
    let _ = refresh_tray_menu(app);
}
/// An app-owned bridge never overwrites a standalone Skills Manager installation.
pub fn publish_cli() {
    let version = env!("SKILLS_MANAGER_UPSTREAM_VERSION");
    let root = host_default_root();
    let bin = root.join("bin");
    if let Err(e) = std::fs::create_dir_all(&bin) {
        eprintln!("CLI bridge: {e}");
        return;
    }
    if let Err(e) = std::fs::write(
        bin.join(".agent-canvas-skills-data"),
        root.to_string_lossy().as_bytes(),
    ) {
        eprintln!("CLI bridge: {e}");
        return;
    }
    let bundled = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("skills-manager-cli")));
    if let Some(path) = bundled {
        if std::fs::read(path).ok() != std::fs::read(core::cli_bridge::bridge_path()).ok() {
            let _ = std::fs::remove_file(bin.join(".version"));
        }
    }
    core::cli_bridge::ensure_bridge(version);
    let source = root.join("adapter-skills/manage-skills");
    let _ = std::fs::create_dir_all(&source);
    let directory = format!("'{}'", bin.to_string_lossy().replace("'", "'\\''"));
    let body = include_str!("../../../third_party/skills-manager/skills/manage-skills/SKILL.md")
        .replace("D=\"$HOME/.skills-manager/bin\"", &format!("D={directory}"))
        .replace("~/.skills-manager/bin", &bin.to_string_lossy());
    if let Err(e) = std::fs::write(source.join("SKILL.md"), body) {
        eprintln!("Management skill adapter: {e}");
    }
}
pub fn init_cli_root() -> anyhow::Result<()> {
    let from_env = std::env::var_os("AGENT_CANVAS_SKILLS_DATA").map(PathBuf::from);
    let root = match from_env {
        Some(path) => path,
        None => {
            let exe = std::env::current_exe()?;
            let marker = exe.parent().unwrap().join(".agent-canvas-skills-data");
            PathBuf::from(std::fs::read_to_string(marker).map_err(|_|anyhow::anyhow!("Use the host-published CLI, or set AGENT_CANVAS_SKILLS_DATA to the host's skill data directory."))?.trim())
        }
    };
    HOST_ROOT
        .set(root)
        .map_err(|_| anyhow::anyhow!("host already initialized"))?;
    Ok(())
}
