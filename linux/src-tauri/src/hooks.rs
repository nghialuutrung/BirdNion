use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::Path,
    process::{Command, Stdio},
    sync::{mpsc, LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Event {
    UsageUpdated,
    QuotaLow,
    QuotaReached,
    QuotaReset,
    RefreshFailed,
    ProviderRecovered,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    id: String,
    enabled: bool,
    event: Event,
    provider: Option<String>,
    threshold: Option<f64>,
    executable: String,
    arguments: Vec<String>,
    timeout_seconds: f64,
}

impl Rule {
    fn valid(&self) -> bool {
        let path = Path::new(&self.executable);
        let valid = |s: &str, max| s.len() <= max && !s.contains('\0');
        !self.id.is_empty()
            && valid(&self.id, 128)
            && path.is_absolute()
            && (!cfg!(windows)
                || path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe")))
            && valid(&self.executable, 4096)
            && self.arguments.len() <= 32
            && self.arguments.iter().all(|s| valid(s, 4096))
            && self.executable.len() + self.arguments.iter().map(String::len).sum::<usize>()
                <= 32 * 1024
            && (0.1..=300.0).contains(&self.timeout_seconds)
            && self.threshold.is_none_or(|t| t > 0.0 && t <= 1.0)
            && self.provider.as_deref().is_none_or(|p| valid(p, 128))
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Hooks {
    enabled: bool,
    events: Vec<Rule>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    provider: String,
    generation: u64,
    failed: bool,
    windows: Vec<Window>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    label: String,
    used_pct: i32,
    window_minutes: Option<i64>,
    used: Option<f64>,
    limit: Option<f64>,
    reset_at: Option<i64>,
    thresholds: [f64; 2],
}

#[derive(Default)]
struct Lane {
    generation: u64,
    failed: bool,
    last_update: Option<Instant>,
    windows: HashMap<String, (f64, Option<i64>)>,
}

type Work = (Rule, Value);
static LANES: LazyLock<Mutex<HashMap<String, Lane>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static QUEUE: LazyLock<mpsc::SyncSender<Work>> = LazyLock::new(|| {
    let (tx, rx) = mpsc::sync_channel::<Work>(32);
    std::thread::spawn(move || {
        for (rule, event) in rx {
            if configured().enabled {
                run(&rule, &event);
            }
        }
    });
    tx
});

fn configured() -> Hooks {
    crate::config::load()
        .extra
        .remove("hooks")
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default()
}

#[tauri::command]
pub fn get_hooks() -> Hooks {
    configured()
}

#[tauri::command]
pub fn save_hooks(hooks: Hooks) -> Result<(), String> {
    let mut ids = HashSet::new();
    if hooks.events.len() > 32
        || hooks
            .events
            .iter()
            .any(|rule| !rule.valid() || !ids.insert(&rule.id))
    {
        return Err("Invalid or duplicate hook rule; use an absolute executable path and check the argument, threshold and timeout limits.".into());
    }
    let value = serde_json::to_value(hooks).map_err(|e| e.to_string())?;
    crate::config::update(|settings| {
        settings.extra.insert("hooks".into(), value);
        Ok(())
    })?;
    if let Ok(mut lanes) = LANES.lock() {
        lanes.clear();
    }
    Ok(())
}

fn observe(
    hooks: &Hooks,
    state: &mut Lane,
    sample: &Observation,
    now: i64,
    tick: Instant,
) -> Vec<Work> {
    if sample.generation < state.generation {
        return vec![];
    }
    if sample.generation != state.generation {
        *state = Lane {
            generation: sample.generation,
            ..Lane::default()
        };
    }
    let mut work = Vec::new();
    let mut emit = |event, window: Option<&Window>, previous: Option<f64>| {
        let iso = |time| {
            chrono::DateTime::from_timestamp(time, 0)
                .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
        };
        let usage = window.map(|w| f64::from(w.used_pct.clamp(0, 100)) / 100.0);
        let mut payload = json!({
            "event": event, "provider": sample.provider, "timestamp": iso(now),
            "window": window.map(|w| &w.label), "usagePercent": usage,
            "windowMinutes": window.and_then(|w| w.window_minutes),
            "used": window.and_then(|w| w.used), "limit": window.and_then(|w| w.limit),
            "resetAt": window.and_then(|w| w.reset_at).and_then(iso),
            "status": (event == Event::RefreshFailed).then_some("fetch_error"),
        });
        if let Some(fields) = payload.as_object_mut() {
            fields.retain(|_, value| !value.is_null());
        }
        for rule in &hooks.events {
            if !rule.enabled
                || !rule.valid()
                || rule.event != event
                || rule
                    .provider
                    .as_ref()
                    .is_some_and(|p| p != &sample.provider)
            {
                continue;
            }
            if event == Event::QuotaLow {
                let (Some(w), Some(before), Some(after)) = (window, previous, usage) else {
                    continue;
                };
                let crossed = |threshold| before < threshold && after >= threshold;
                if !rule.threshold.map_or_else(
                    || {
                        w.thresholds
                            .into_iter()
                            .any(|remaining| crossed((100.0 - remaining) / 100.0))
                    },
                    crossed,
                ) {
                    continue;
                }
            }
            work.push((rule.clone(), payload.clone()));
        }
    };
    if sample.failed {
        if !state.failed {
            emit(Event::RefreshFailed, None, None);
        }
        state.failed = true;
        return work;
    }
    if state.failed {
        emit(Event::ProviderRecovered, None, None);
    }
    state.failed = false;
    if state
        .last_update
        .is_none_or(|last| tick.duration_since(last) >= Duration::from_secs(30))
    {
        emit(Event::UsageUpdated, sample.windows.first(), None);
        state.last_update = Some(tick);
    }
    for window in &sample.windows {
        let entry = state
            .windows
            .entry(window.label.clone())
            .or_insert((f64::NAN, None));
        let usage = f64::from(window.used_pct.clamp(0, 100)) / 100.0;
        if entry.0 < usage {
            emit(Event::QuotaLow, Some(window), Some(entry.0));
        }
        if entry.0 < 1.0 && usage >= 1.0 {
            emit(Event::QuotaReached, Some(window), None);
        }
        if matches!((entry.1, window.reset_at), (Some(before), Some(after)) if before <= now && after > before)
        {
            emit(Event::QuotaReset, Some(window), None);
        }
        *entry = (usage, window.reset_at.or(entry.1));
    }
    work
}

#[tauri::command]
pub fn observe_hooks(observations: Vec<Observation>) {
    let hooks = configured();
    if !hooks.enabled || hooks.events.is_empty() || hooks.events.len() > 32 {
        return;
    }
    let Ok(mut lanes) = LANES.lock() else { return };
    for sample in observations.iter().take(64) {
        if sample.provider.len() > 128
            || sample.windows.len() > 32
            || sample.windows.iter().any(|w| w.label.len() > 256)
        {
            continue;
        }
        if lanes.len() >= 128 && !lanes.contains_key(&sample.provider) {
            continue;
        }
        let state = lanes.entry(sample.provider.clone()).or_default();
        for work in observe(
            &hooks,
            state,
            sample,
            chrono::Utc::now().timestamp(),
            Instant::now(),
        ) {
            let _ = QUEUE.try_send(work);
        }
    }
}

fn run(rule: &Rule, event: &Value) {
    let Ok(payload) = serde_json::to_vec(event) else {
        return;
    };
    if payload.len() > 4096 || !rule.valid() {
        return;
    }
    let mut cmd = Command::new(&rule.executable);
    cmd.args(&rule.arguments)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    for key in [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TERM",
        "TMPDIR",
        "SystemRoot",
        "USERPROFILE",
        "TEMP",
        "TMP",
    ] {
        if let Some(value) = std::env::var_os(key) {
            cmd.env(key, value);
        }
    }
    for (key, name) in [
        ("event", "EVENT"),
        ("provider", "PROVIDER"),
        ("timestamp", "TIMESTAMP"),
        ("window", "WINDOW"),
        ("usagePercent", "USAGE_PERCENT"),
        ("windowMinutes", "WINDOW_MINUTES"),
        ("used", "USED"),
        ("limit", "LIMIT"),
        ("resetAt", "RESET_AT"),
        ("status", "STATUS"),
    ] {
        if let Some(value) = event.get(key) {
            cmd.env(
                format!("BIRDNION_{name}"),
                value
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| value.to_string()),
            );
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = cmd.spawn() else { return };
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&payload);
        });
    }
    let deadline = Instant::now() + Duration::from_secs_f64(rule.timeout_seconds);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hooks_fire_on_edges_and_do_not_carry_windows_across_identities() {
        let executable = if cfg!(windows) {
            r"C:\Tools\demo.exe"
        } else {
            "/usr/bin/true"
        };
        let mut hooks = Hooks {
            enabled: true,
            events: vec![],
        };
        for event in [
            Event::UsageUpdated,
            Event::QuotaLow,
            Event::QuotaReached,
            Event::QuotaReset,
            Event::RefreshFailed,
            Event::ProviderRecovered,
        ] {
            hooks.events.push(Rule {
                id: format!("{event:?}"),
                enabled: true,
                event,
                provider: None,
                threshold: None,
                executable: executable.into(),
                arguments: vec![],
                timeout_seconds: 10.0,
            });
        }
        let mut state = Lane::default();
        let now = Instant::now();
        let mut sample: Observation = serde_json::from_value(json!({"provider":"codex","generation":1,"failed":false,"windows":[{"label":"5h","usedPct":40,"resetAt":10,"thresholds":[50,20]}]})).unwrap();
        let events = |work: Vec<Work>| {
            work.into_iter()
                .map(|(rule, _)| rule.event)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            events(observe(&hooks, &mut state, &sample, 1, now)),
            vec![Event::UsageUpdated]
        );
        sample.windows[0].used_pct = 100;
        sample.windows[0].reset_at = Some(20);
        assert_eq!(
            events(observe(&hooks, &mut state, &sample, 11, now)),
            vec![Event::QuotaLow, Event::QuotaReached, Event::QuotaReset]
        );
        assert!(observe(&hooks, &mut state, &sample, 11, now).is_empty());
        sample.failed = true;
        assert_eq!(
            events(observe(&hooks, &mut state, &sample, 11, now)),
            vec![Event::RefreshFailed]
        );
        assert!(observe(&hooks, &mut state, &sample, 11, now).is_empty());
        sample.failed = false;
        assert_eq!(
            events(observe(&hooks, &mut state, &sample, 11, now)),
            vec![Event::ProviderRecovered]
        );
        sample.generation = 2;
        assert_eq!(
            events(observe(&hooks, &mut state, &sample, 11, now)),
            vec![Event::UsageUpdated]
        );
    }
}
