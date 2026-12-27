use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Manager;

const RETRY_WINDOW: Duration = Duration::from_secs(60);
const MAX_RELOADS: usize = 2;

#[derive(Default)]
pub struct DisplayRecovery {
    failures: Mutex<VecDeque<Instant>>,
}

impl DisplayRecovery {
    fn should_reload(&self, now: Instant) -> bool {
        let Ok(mut failures) = self.failures.lock() else {
            return false;
        };
        while failures
            .front()
            .is_some_and(|last| now.duration_since(*last) >= RETRY_WINDOW)
        {
            failures.pop_front();
        }
        if failures.len() >= MAX_RELOADS {
            return false;
        }
        failures.push_back(now);
        true
    }
}

pub fn startup_url(recovery: bool) -> url::Url {
    let mut url: url::Url = (if cfg!(debug_assertions) {
        "http://localhost:1420/"
    } else {
        "tauri://localhost/"
    })
    .parse()
    .expect("Static startup URL is valid");
    if recovery {
        url.set_query(Some("displayRecovery=1"));
    }
    url
}

pub fn install(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .manage(DisplayRecovery::default())
        .on_web_content_process_terminate(|webview| {
            if webview.label() != "main" {
                return;
            }
            let reload = webview
                .state::<DisplayRecovery>()
                .should_reload(Instant::now());
            let message = if reload {
                "Workspace renderer exited; reloading the interface."
            } else {
                "Workspace renderer exited repeatedly; opening manual recovery."
            };
            eprintln!("{message}");
            let config = &webview.state::<crate::DesktopState>().config;
            let path = config.install_dir.join("logs/display-recovery.log");
            // Persist one bounded diagnostic even if the renderer cannot run JS.
            if let Some(parent) = path.parent() {
                if std::fs::create_dir_all(parent).is_ok() {
                    let timestamp = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs();
                    let _ = crate::runtime::private_write(
                        &path,
                        format!("{timestamp} {message}\n").as_bytes(),
                        false,
                    );
                }
            }
            let result = if reload {
                webview.reload()
            } else {
                webview.navigate(startup_url(true))
            };
            if let Err(error) = result {
                eprintln!("Display recovery failed: {error}");
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_renderer_exits_stop_reloading_until_the_window_expires() {
        let recovery = DisplayRecovery::default();
        let now = Instant::now();
        assert!(recovery.should_reload(now));
        assert!(recovery.should_reload(now + Duration::from_secs(1)));
        assert!(!recovery.should_reload(now + Duration::from_secs(2)));
        assert!(!recovery.should_reload(now + Duration::from_secs(59)));
        assert!(recovery.should_reload(now + RETRY_WINDOW));
        assert!(!recovery.should_reload(now + RETRY_WINDOW));
        assert!(recovery.should_reload(now + RETRY_WINDOW + Duration::from_secs(1)));
    }

    #[test]
    fn fallback_requires_an_explicit_retry() {
        assert_eq!(startup_url(true).query(), Some("displayRecovery=1"));
        assert_eq!(startup_url(false).query(), None);
    }
}
