use agent_canvas_skills_host::{commands, core, runtime, HOST_ROOT};
use core::{install_cancel::InstallCancelRegistry, skill_store::SkillStore};
use runtime::Emitter;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::{
    io::{BufRead, Write},
    marker::PhantomData,
    path::PathBuf,
    sync::{Arc, Mutex},
};

struct Host {
    store: Arc<SkillStore>,
    cancel: Arc<InstallCancelRegistry>,
    app: runtime::AppHandle,
}
fn argument<T: DeserializeOwned>(args: &Value, camel: &str, snake: &str) -> Result<T, String> {
    serde_json::from_value(
        args.get(camel)
            .or_else(|| args.get(snake))
            .cloned()
            .unwrap_or(Value::Null),
    )
    .map_err(|e| format!("Invalid argument {camel}: {e}"))
}
include!(concat!(env!("OUT_DIR"), "/dispatch.rs"));
pub fn refresh_tray_menu<R: runtime::Runtime>(app: &runtime::AppHandle<R>) -> Result<(), String> {
    app.emit("app-files-changed", ()).map_err(|e| e.to_string())
}
pub fn schedule_tray_refresh(app: &runtime::AppHandle) {
    let _ = refresh_tray_menu(app);
}
#[derive(Deserialize)]
struct Request {
    id: u64,
    command: String,
    #[serde(default)]
    args: Value,
}
impl Host {
    async fn native(&self, command: &str, args: Value) -> Result<Value, String> {
        match command {
            "__capabilities" => Ok(
                json!({"commands":serde_json::from_str::<Value>(include_str!(concat!(env!("OUT_DIR"),"/commands.json"))).unwrap(),"upstream":env!("SKILLS_MANAGER_UPSTREAM_VERSION")}),
            ),
            "__register_project" => {
                let id: String = argument(&args, "id", "id")?;
                let path: String = argument(&args, "path", "path")?;
                let name: String = argument(&args, "name", "name")?;
                if !std::path::Path::new(&path).is_dir() {
                    return Err("Project directory does not exist".into());
                }
                let now = chrono::Utc::now().timestamp_millis();
                self.store
                    .insert_project(&core::skill_store::ProjectRecord {
                        id: id.clone(),
                        name,
                        path,
                        workspace_type: "project".into(),
                        linked_agent_key: None,
                        linked_agent_name: None,
                        disabled_path: None,
                        sort_order: 0,
                        created_at: now,
                        updated_at: now,
                    })
                    .map_err(|e| e.to_string())?;
                Ok(json!(id))
            }
            "__install_control_skill" => serde_json::to_value(
                commands::skills::install_local(
                    agent_canvas_skills_host::host_default_root()
                        .join("adapter-skills/manage-skills")
                        .to_string_lossy()
                        .to_string(),
                    None,
                    runtime::State(&self.store),
                )
                .await
                .map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string()),
            "__catalog" => self
                .store
                .get_all_skills()
                .map(|skills| json!(skills))
                .map_err(|e| e.to_string()),
            "__events" => Ok(json!(self
                .app
                .events
                .lock()
                .unwrap()
                .drain(..)
                .collect::<Vec<_>>())),
            "update_install_blocker" => {
                Ok(json!("Application updates are managed by Agent Canvas."))
            }
            _ => Err(format!(
                "Command {command} is not available in the host adapter"
            )),
        }
    }
}
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let data = std::env::args()
        .nth(1)
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("An explicit host data directory is required"))?;
    HOST_ROOT.set(data.clone()).unwrap();
    runtime::install_logger();
    let (store, _timings) = core::app_state::initialize_store()?;
    core::merge::recover_on_startup(&store, &core::central_repo::skills_dir());
    agent_canvas_skills_host::publish_cli();
    let app = runtime::AppHandle {
        events: Arc::new(Mutex::new(Vec::new())),
        runtime: PhantomData,
    };
    core::panic_log::install_panic_hook(app.clone());
    let host = Arc::new(Host {
        store: store.clone(),
        cancel: Arc::new(InstallCancelRegistry::new()),
        app: app.clone(),
    });
    let repair_store = store.clone();
    tokio::task::spawn_blocking(move || {
        commands::agent_workspace::backfill_stranded_agent_targets(&repair_store);
    });
    core::auto_backup::start(app.clone(), store.clone());
    core::skill_auto_updater::start(app.clone(), store.clone());
    core::file_watcher::start_file_watcher(app, store);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Request>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            match serde_json::from_str::<Request>(&line) {
                Ok(req) => {
                    if tx.send(req).is_err() {
                        break;
                    }
                }
                Err(e) => eprintln!("Invalid host request: {e}"),
            }
        }
    });
    let tasks = Arc::new(tokio::sync::Semaphore::new(64));
    while let Some(req) = rx.recv().await {
        let permit = tasks.clone().acquire_owned().await?;
        let host = host.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let result = host.invoke(&req.command, req.args).await;
            if result.is_ok()
                && !req.command.starts_with("get_")
                && !req.command.starts_with("check_")
                && !req.command.starts_with("__")
                && !req.command.starts_with("log_")
                && !req.command.starts_with("fetch_")
                && !req.command.starts_with("search_")
                && !["backup_device_name", "slugify_skill_names"].contains(&req.command.as_str())
            {
                let _ = host.app.emit("app-files-changed", ());
            }
            let response = match result {
                Ok(value) => json!({"id":req.id,"ok":true,"value":value}),
                Err(error) => json!({"id":req.id,"ok":false,"error":error}),
            };
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{}", response);
        });
    }
    let _drained = tasks.acquire_many(64).await?;
    core::auto_backup::commit_on_exit(&host.store);
    Ok(())
}
