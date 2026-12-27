//! Headless implementation of the upstream command runtime. Business logic is generated unchanged.
use serde::Serialize;
use std::{
    marker::PhantomData,
    ops::Deref,
    sync::{Arc, Mutex},
};
#[derive(Debug)]
pub struct Error(pub String);
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}
impl std::error::Error for Error {}
pub trait Manager {}
pub struct Paths;
impl Paths {
    pub fn app_log_dir(&self) -> std::io::Result<std::path::PathBuf> {
        let path = crate::host_default_root().join("logs");
        std::fs::create_dir_all(&path)?;
        Ok(path)
    }
}
pub struct PackageInfo {
    pub name: String,
}
pub struct Config {
    pub version: Option<String>,
}

pub mod async_runtime {
    pub use tokio::{spawn, task::spawn_blocking};
}
pub struct State<'a, T: Send + Sync + 'static>(pub &'a T);
impl<T: Send + Sync + 'static> State<'_, T> {
    pub fn inner(&self) -> &T {
        self.0
    }
}
impl<T: Send + Sync + 'static> Deref for State<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        self.0
    }
}
pub trait Runtime: Send + Sync + Clone + 'static {}
#[derive(Clone)]
pub struct HostRuntime;
impl Runtime for HostRuntime {}
#[derive(Clone)]
pub struct AppHandle<R: Runtime = HostRuntime> {
    pub events: Arc<Mutex<Vec<serde_json::Value>>>,
    pub runtime: PhantomData<R>,
}
pub trait Emitter {
    fn emit<T: Serialize + Clone>(&self, event: &str, payload: T) -> std::io::Result<()>;
}
impl<R: Runtime> Emitter for AppHandle<R> {
    fn emit<T: Serialize + Clone>(&self, event: &str, payload: T) -> std::io::Result<()> {
        let mut events = self.events.lock().unwrap();
        events.push(serde_json::json!({"event":event,"payload":serde_json::to_value(payload)?}));
        if events.len() > 4096 {
            events.remove(0);
        }
        Ok(())
    }
}

impl<R: Runtime> AppHandle<R> {
    pub fn path(&self) -> Paths {
        Paths
    }
    pub fn package_info(&self) -> PackageInfo {
        PackageInfo {
            name: "agent-canvas-skills-host".into(),
        }
    }
    pub fn config(&self) -> Config {
        Config {
            version: Some(env!("SKILLS_MANAGER_UPSTREAM_VERSION").into()),
        }
    }
}

struct HostLogger;
impl log::Log for HostLogger {
    fn enabled(&self, meta: &log::Metadata) -> bool {
        meta.level() <= log::Level::Info
    }
    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        use std::io::Write;
        let path = crate::host_default_root().join("logs/agent-canvas-skills-host.log");
        if std::fs::metadata(&path)
            .map(|m| m.len() > 2 * 1024 * 1024)
            .unwrap_or(false)
        {
            let _ = std::fs::rename(&path, path.with_extension("previous.log"));
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            let _ = writeln!(
                file,
                "{} {} [{}] {}",
                chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z"),
                record.level(),
                record.target(),
                record.args()
            );
        }
    }
    fn flush(&self) {}
}
pub fn install_logger() {
    let _ = std::fs::create_dir_all(crate::host_default_root().join("logs"));
    let _ = log::set_logger(&HostLogger);
    log::set_max_level(log::LevelFilter::Info);
}
