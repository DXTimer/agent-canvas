use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    ffi::CString,
    sync::{
        atomic::{AtomicBool, Ordering},
        Condvar, Mutex,
    },
    time::Duration,
};
use tauri::Emitter;

static VISIBLE: AtomicBool = AtomicBool::new(true);
static FOCUSED: AtomicBool = AtomicBool::new(true);
static NOTIFICATIONS: AtomicBool = AtomicBool::new(false);
static NOTIFICATION_WAKE: (Mutex<()>, Condvar) = (Mutex::new(()), Condvar::new());

#[derive(Clone, Copy, Serialize)]
pub struct Activity {
    visible: bool,
    focused: bool,
}

#[tauri::command]
pub fn desktop_activity() -> Activity {
    Activity {
        visible: VISIBLE.load(Ordering::Relaxed),
        focused: FOCUSED.load(Ordering::Relaxed),
    }
}

#[no_mangle]
pub extern "C" fn ac_window_activity(visible: bool, focused: bool) {
    VISIBLE.store(visible, Ordering::Relaxed);
    FOCUSED.store(focused, Ordering::Relaxed);
    if let Some(app) = crate::APPLICATION.get() {
        let _ = app.emit_to("main", "desktop:activity", desktop_activity());
    }
}

#[tauri::command]
pub fn desktop_set_notifications(
    state: tauri::State<'_, crate::DesktopState>,
    enabled: bool,
) -> Result<(), String> {
    let _guard = NOTIFICATION_WAKE.0.lock().unwrap();
    if NOTIFICATIONS.load(Ordering::Relaxed) == enabled {
        return Ok(());
    }
    std::fs::create_dir_all(&state.config.install_dir).map_err(|e| e.to_string())?;
    crate::runtime::private_write(
        &preference_path(&state.config),
        if enabled { b"1" } else { b"0" },
        false,
    )?;
    NOTIFICATIONS.store(enabled, Ordering::Relaxed);
    NOTIFICATION_WAKE.1.notify_one();
    Ok(())
}

fn preference_path(config: &crate::config::DesktopConfig) -> std::path::PathBuf {
    config.install_dir.join(if config.is_development() {
        "desktop-notifications-development"
    } else {
        "desktop-notifications"
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attention {
    id: String,
    session_id: Option<String>,
    title: String,
    state: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Default)]
struct AttentionTracker {
    initialized: bool,
    statuses: HashMap<String, String>,
}
impl AttentionTracker {
    fn update(
        &mut self,
        items: Vec<Attention>,
        focused: bool,
        mut notify: impl FnMut(&Attention) -> bool,
    ) {
        let mut next = HashMap::new();
        let mut notified = HashSet::new();
        for item in items {
            let previous = self.statuses.get(&item.id);
            let attention = item.state == "open"
                && item.session_id.is_some()
                && matches!(
                    item.kind.as_str(),
                    "question"
                        | "failed"
                        | "approval_needed"
                        | "blocked"
                        | "review_ready"
                );
            if self.initialized && !focused && attention && previous != Some(&item.state) {
                let session_id = item.session_id.as_ref().unwrap();
                if !notified.contains(session_id) {
                    if !notify(&item) {
                        // Retry transient notification failures while attention is needed.
                        if let Some(previous) = previous {
                            next.insert(item.id, previous.clone());
                        }
                        continue;
                    }
                    notified.insert(session_id.clone());
                }
            }
            next.insert(item.id, item.state);
        }
        self.statuses = next;
        self.initialized = true;
    }
}

pub fn start(config: crate::config::DesktopConfig) {
    NOTIFICATIONS.store(
        std::fs::read(preference_path(&config)).is_ok_and(|v| v == b"1"),
        Ordering::Relaxed,
    );
    std::thread::spawn(move || {
        let Ok(client) = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
        else {
            return;
        };
        let mut tracker = AttentionTracker::default();
        loop {
            {
                let mut guard = NOTIFICATION_WAKE.0.lock().unwrap();
                while !NOTIFICATIONS.load(Ordering::Relaxed) {
                    tracker = AttentionTracker::default();
                    guard = NOTIFICATION_WAKE.1.wait(guard).unwrap();
                }
            }
            if NOTIFICATIONS.load(Ordering::Relaxed) {
                // Native ownership survives WebView suspension. Reuse the
                // daemon's fleet membership, authentication and session view.
                if let Ok(items) = client
                    .get(format!("{}/api/attention", config.daemon_origin()))
                    .send()
                    .and_then(|r| r.error_for_status())
                    .and_then(|r| r.json::<Vec<Attention>>())
                {
                    if NOTIFICATIONS.load(Ordering::Relaxed) {
                        tracker.update(items, FOCUSED.load(Ordering::Relaxed), |item| {
                            if !NOTIFICATIONS.load(Ordering::Relaxed)
                                || FOCUSED.load(Ordering::Relaxed)
                            {
                                return true;
                            }
                            let Some(session_id) = &item.session_id else {
                                return true;
                            };
                            if !crate::valid_session_id(session_id) {
                                return true;
                            }
                            let Ok(id) = CString::new(session_id.as_str()) else {
                                return true;
                            };
                            let Ok(title) =
                                CString::new(item.title.chars().take(128).collect::<String>())
                            else {
                                return true;
                            };
                            unsafe { crate::ac_notify_session(id.as_ptr(), title.as_ptr()) }
                        });
                    }
                }
            } else {
                tracker = AttentionTracker::default();
            }
            let guard = NOTIFICATION_WAKE.0.lock().unwrap();
            if NOTIFICATIONS.load(Ordering::Relaxed) {
                let _ = NOTIFICATION_WAKE
                    .1
                    .wait_timeout(guard, Duration::from_secs(2))
                    .unwrap();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session(state: &str) -> Attention {
        Attention {
            id: "one".into(),
            session_id: Some("session".into()),
            title: "Session".into(),
            state: state.into(),
            kind: "approval_needed".into(),
        }
    }
    #[test]
    fn baseline_focus_deduplication_and_retry() {
        let mut tracker = AttentionTracker::default();
        tracker.update(vec![session("open")], false, |_| panic!("baseline"));
        tracker.update(vec![session("resolved")], false, |_| panic!("running"));
        let mut attempts = 0;
        tracker.update(vec![session("open")], false, |_| {
            attempts += 1;
            false
        });
        tracker.update(vec![session("open")], false, |_| {
            attempts += 1;
            true
        });
        tracker.update(vec![session("open")], false, |_| panic!("duplicate"));
        tracker.update(vec![session("resolved")], true, |_| panic!("resolved"));
        tracker.update(vec![session("open")], true, |_| panic!("focused"));
        tracker.update(vec![session("open")], false, |_| panic!("already seen"));
        assert_eq!(attempts, 2);
    }

    #[test]
    fn new_attention_is_grouped_by_session_and_non_session_items_are_ignored() {
        let mut tracker = AttentionTracker::default();
        tracker.update(vec![], false, |_| panic!("baseline"));
        let mut second = session("open");
        second.id = "second".into();
        second.kind = "failed".into();
        let mut node = session("open");
        node.id = "node".into();
        node.session_id = None;
        let mut calls = 0;
        tracker.update(vec![session("open"), second, node], false, |_| {
            calls += 1;
            true
        });
        assert_eq!(calls, 1);
    }
}
