use crate::{
    config::{DesktopConfig, DesktopStatus},
    runtime,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DevelopmentContract {
    protocol: u32,
    mode: String,
    version: String,
    daemon_origin: String,
}

fn health(client: &reqwest::blocking::Client, url: &str) -> Option<serde_json::Value> {
    let value: serde_json::Value = client
        .get(url)
        .send()
        .ok()?
        .error_for_status()
        .ok()?
        .json()
        .ok()?;
    (value["ok"] == true && value["hostId"].as_str().is_some_and(|id| !id.is_empty()))
        .then_some(value)
}

/// Attach only: never inspect, install, update or recover a managed runtime here.
pub fn status(config: &DesktopConfig) -> DesktopStatus {
    let mut status = DesktopStatus {
        development: true,
        phase: "stopped",
        message: format!(
            "Start bun run dev in this checkout, then retry. Waiting for the daemon on port {}.",
            config.port
        ),
        control_url: config.origin(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        runtime_version: None,
        can_initialize: false,
        updates_available: false,
        update_message: None,
    };
    let Ok(client) = runtime::client() else {
        return status;
    };
    let Some(direct) = health(&client, &config.health_url()) else {
        return status;
    };
    status.phase = "starting";
    status.message = format!("The daemon is running. Start or restart bun run dev (or bun run dev:control) to serve the development interface at {}.", config.origin());
    let contract = client
        .get(format!(
            "{}/__agent-canvas/desktop-dev.json",
            config.origin()
        ))
        .send()
        .ok()
        .and_then(|response| response.error_for_status().ok())
        .and_then(|response| response.json::<DevelopmentContract>().ok());
    let Some(contract) = contract else {
        return status;
    };
    if contract.protocol != 1
        || contract.mode != "development"
        || contract.version != env!("CARGO_PKG_VERSION")
        || contract.daemon_origin != format!("http://127.0.0.1:{}", config.port)
    {
        status.phase = "incompatible";
        status.message = "The development frontend and desktop settings differ. Run bun run dev and bun run dev:desktop from the same checkout and restart both after changing ports or desktop versions.".into();
        return status;
    }
    let Some(proxied) = health(&client, &format!("{}/health", config.origin())) else {
        status.message = "Vite is running, but its daemon connection is unavailable. Check the bun run dev terminal and retry.".into();
        return status;
    };
    if direct["hostId"] != proxied["hostId"] || direct["dataDir"] != proxied["dataDir"] {
        status.phase = "incompatible";
        status.message = "Vite is connected to a different daemon. Check the development port configuration and restart bun run dev.".into();
        return status;
    }
    status.phase = "ready";
    status.message =
        "Connected to your development workspace. Keep bun run dev running in its terminal.".into();
    status.runtime_version = Some(contract.version);
    status
}

#[cfg(all(test, debug_assertions))]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::{
        collections::BTreeMap,
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        thread,
    };

    struct Server {
        port: u16,
        routes: Arc<Mutex<BTreeMap<String, Value>>>,
        stopped: Arc<AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }
    impl Server {
        fn new() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let routes = Arc::new(Mutex::new(BTreeMap::<String, Value>::new()));
            let stopped = Arc::new(AtomicBool::new(false));
            let values = routes.clone();
            let stop = stopped.clone();
            let worker = thread::spawn(move || {
                for stream in listener.incoming() {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let mut stream = stream.unwrap();
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(1)))
                        .unwrap();
                    let mut bytes = [0; 4096];
                    let count = stream.read(&mut bytes).unwrap_or(0);
                    let request = String::from_utf8_lossy(&bytes[..count]);
                    let path = request.split_whitespace().nth(1).unwrap_or("/");
                    let body = values.lock().unwrap().get(path).cloned();
                    let status = if body.is_some() {
                        "200 OK"
                    } else {
                        "404 Not Found"
                    };
                    let body = body.unwrap_or(Value::Null).to_string();
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                }
            });
            Self {
                port,
                routes,
                stopped,
                worker: Some(worker),
            }
        }
        fn set(&self, path: &str, value: Value) {
            self.routes.lock().unwrap().insert(path.into(), value);
        }
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.stopped.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(("127.0.0.1", self.port));
            self.worker.take().unwrap().join().unwrap();
        }
    }
    fn setup() -> (Server, Server, DesktopConfig) {
        let daemon = Server::new();
        let vite = Server::new();
        let health = json!({"ok": true, "hostId": "shared-host", "dataDir": "/shared-data"});
        daemon.set("/health", health.clone());
        vite.set("/health", health);
        vite.set("/__agent-canvas/desktop-dev.json", contract(daemon.port));
        let config = DesktopConfig {
            install_dir: std::env::temp_dir().join(format!(
                "ac-attach-must-not-exist-{}-{}",
                std::process::id(),
                vite.port
            )),
            port: daemon.port,
            development_origin: Some(format!("http://127.0.0.1:{}", vite.port)),
        };
        (daemon, vite, config)
    }
    fn contract(port: u16) -> Value {
        json!({"protocol": 1, "mode": "development", "version": env!("CARGO_PKG_VERSION"), "daemonOrigin": format!("http://127.0.0.1:{port}")})
    }
    #[test]
    fn connects_without_a_packaged_manifest_or_installation() {
        let (_daemon, _vite, config) = setup();
        let status = runtime::status(&config);
        assert_eq!(status.phase, "ready");
        assert!(status.development);
        assert!(!status.can_initialize && !status.updates_available);
        assert!(config.require_managed_runtime().is_err());
        assert!(!config.install_dir.exists());
    }
    #[test]
    fn rejects_wrong_ports_versions_and_proxies() {
        let (daemon, vite, config) = setup();
        for (key, wrong) in [
            ("protocol", json!(2)),
            ("mode", json!("release")),
            ("version", json!("0.0.0")),
            ("daemonOrigin", json!("http://127.0.0.1:1")),
        ] {
            let mut value = contract(daemon.port);
            value[key] = wrong;
            vite.set("/__agent-canvas/desktop-dev.json", value);
            assert_eq!(runtime::status(&config).phase, "incompatible", "{key}");
        }
        vite.set("/__agent-canvas/desktop-dev.json", contract(daemon.port));
        vite.set(
            "/health",
            json!({"ok":true,"hostId":"other-host","dataDir":"/shared-data"}),
        );
        assert_eq!(runtime::status(&config).phase, "incompatible");
        vite.set(
            "/health",
            json!({"ok":true,"hostId":"shared-host","dataDir":"/other-data"}),
        );
        assert_eq!(runtime::status(&config).phase, "incompatible");
    }
    #[test]
    fn missing_frontend_or_daemon_never_offers_runtime_installation() {
        let (daemon, vite, config) = setup();
        vite.routes
            .lock()
            .unwrap()
            .remove("/__agent-canvas/desktop-dev.json");
        let waiting = runtime::status(&config);
        assert_eq!(waiting.phase, "starting");
        assert!(waiting.message.contains("dev:control"));
        assert!(!waiting.can_initialize);
        drop(daemon);
        let waiting = runtime::status(&config);
        assert_eq!(waiting.phase, "stopped");
        assert!(waiting.message.contains("bun run dev"));
        assert!(!waiting.can_initialize);
        assert!(!config.install_dir.exists());
    }
}
