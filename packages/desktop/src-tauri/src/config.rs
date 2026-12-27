use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};

#[derive(Clone, Debug)]
pub struct DesktopConfig {
    pub install_dir: PathBuf,
    pub port: u16,
    pub development_origin: Option<String>,
}

impl DesktopConfig {
    pub fn load() -> Result<Self, String> {
        let home = std::env::var_os("HOME").ok_or("Home directory is unavailable")?;
        let install_dir = std::env::var_os("AGENT_CANVAS_INSTALL_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(home).join(".agent-canvas/daemon"));
        let persisted = fs::read_to_string(install_dir.join("daemon.env")).unwrap_or_default();
        let persisted_port = persisted
            .lines()
            .find_map(|line| line.strip_prefix("AGENT_CANVAS_DAEMON_PORT="));
        let port = std::env::var("AGENT_CANVAS_DAEMON_PORT")
            .ok()
            .or_else(|| persisted_port.map(str::to_owned))
            .map(|value| value.parse::<u16>().map_err(|_| "Invalid daemon port"))
            .transpose()?
            .unwrap_or(43187);
        if port == 0 {
            return Err("Daemon port must be nonzero".into());
        }
        let development_origin = if cfg!(debug_assertions) {
            std::env::var("AGENT_CANVAS_DESKTOP_DEV_ORIGIN")
                .ok()
                .map(|value| validate_development_origin(&value))
                .transpose()?
        } else {
            None
        };
        Ok(Self {
            install_dir,
            port,
            development_origin,
        })
    }

    pub fn origin(&self) -> String {
        if self.is_development() {
            return self.development_origin.clone().unwrap();
        }
        self.daemon_origin()
    }
    pub fn daemon_origin(&self) -> String {
        format!("http://localhost:{}", self.port)
    }
    pub fn is_development(&self) -> bool {
        cfg!(debug_assertions) && self.development_origin.is_some()
    }
    pub fn require_managed_runtime(&self) -> Result<(), String> {
        if self.is_development() {
            Err("Development mode connects to bun run dev. Runtime installation, login startup and updates are managed outside this window.".into())
        } else {
            Ok(())
        }
    }
    pub fn health_url(&self) -> String {
        format!("http://127.0.0.1:{}/health", self.port)
    }
}

fn validate_development_origin(value: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(value).map_err(|_| "Invalid development control origin")?;
    if url.scheme() != "http"
        || !matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.port_or_known_default() == Some(0)
    {
        return Err("Development control must use one exact localhost HTTP origin.".into());
    }
    Ok(url.origin().ascii_serialization())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeManifest {
    pub protocol: u32,
    pub version: String,
    pub release_id: String,
    pub files: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub development: bool,
    pub phase: &'static str,
    pub message: String,
    pub control_url: String,
    pub app_version: String,
    pub runtime_version: Option<String>,
    pub can_initialize: bool,
    pub updates_available: bool,
    pub update_message: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn development_origin_is_exact_and_local() {
        assert_eq!(
            validate_development_origin("http://localhost:5173/").unwrap(),
            "http://localhost:5173"
        );
        for value in [
            "https://localhost:5173",
            "http://example.com:5173",
            "http://localhost.evil:5173",
            "http://user@localhost:5173",
            "http://localhost:5173/path",
            "http://localhost:5173/?x=1",
            "http://localhost:5173/#x",
            "http://localhost:0",
        ] {
            assert!(validate_development_origin(value).is_err(), "{value}");
        }
    }
}
