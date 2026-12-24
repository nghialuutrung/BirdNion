use chrono::{DateTime, Datelike, Duration, Local, Weekday};
use serde_json::{json, Value};
use std::sync::LazyLock;
use tauri::ipc::{Invoke, InvokeBody};

use crate::usage::{DailyModel, DailyUsage, HourlyUsage, UsageReport};

pub(crate) static ENABLED: LazyLock<bool> =
    LazyLock::new(|| std::env::var("BIRDNION_DEMO").as_deref() == Ok("1"));

static CLAUDE_PROFILE: std::sync::Mutex<(&str, bool)> =
    std::sync::Mutex::new(("studio", false));

const SOURCES: [(&str, &str, &str, &str, &str); 3] = [
    (
        "claude",
        "Claude",
        "Max",
        "studio@example.test",
        "Claude Sonnet 4.6",
    ),
    ("codex", "Codex", "Pro", "dev@example.test", "GPT-5.4"),
    (
        "grok",
        "Grok",
        "SuperGrok",
        "labs@example.test",
        "Grok Code Fast",
    ),
];

pub(crate) fn handle(invoke: Invoke) -> Option<Invoke> {
    let command = invoke.message.command();
    if native_window_command(command) {
        return Some(invoke);
    }
    let args = match invoke.message.payload() {
        InvokeBody::Json(value) => value,
        InvokeBody::Raw(_) => &Value::Null,
    };
    match response(command, args, Local::now()) {
        Ok(value) => invoke.resolver.resolve(value),
        Err(message) => invoke.resolver.reject(message),
    }
    None
}

fn native_window_command(command: &str) -> bool {
    matches!(
        command,
        "open_settings_window"
            | "open_side_panel"
            | "update_side_panel"
            | "close_side_panel"
            | "resize_side_panel"
            | "get_burn_down_open"
            | "set_burn_down_open"
            | "set_tray_status"
            | "set_tray_tooltip"
            | "windows_tray_icon_size"
            | "localize_live_quota_menu"
            | "get_popover_shortcut"
            | "set_popover_shortcut"
            | "quit_app"
    )
}

fn settings() -> Value {
    json!({
        "version": 1, "settingsRevision": 0, "appearance": "auto",
        "active_codex_account": "demo-codex",
        "providers": SOURCES.map(|(id, ..)| json!({"id": id, "enabled": true, "showInTray": true}))
    })
}

fn statuses(now: DateTime<Local>) -> Vec<Value> {
    let mut rows = sample_statuses(now);
    match std::env::var("BIRDNION_DEMO_TRAY_STATE").as_deref() {
        Ok("critical") => apply_tray_state(&mut rows, "critical", now.timestamp()),
        Ok("stale") => apply_tray_state(&mut rows, "stale", now.timestamp()),
        Ok("disconnected") => apply_tray_state(&mut rows, "disconnected", now.timestamp()),
        _ => {}
    }
    rows
}

fn apply_tray_state(rows: &mut [Value], state: &str, now: i64) {
    for row in rows {
        match state {
            "critical" if row["id"] == "claude" => {
                row["windows"][0]["usedPct"] = json!(94);
                row["windows"][0]["remainingPct"] = json!(6);
            }
            "stale" => {
                row["lastUpdated"] = json!(now - 1200);
                if let Some(windows) = row["windows"].as_array_mut() {
                    for window in windows {
                        window["resetsAt"] = json!(now - 600);
                    }
                }
            }
            "disconnected" => {
                row["windows"] = json!([]);
                row["error"] = json!("Not connected (sample data)");
            }
            _ => {}
        }
    }
}

fn sample_statuses(now: DateTime<Local>) -> Vec<Value> {
    let claude = CLAUDE_PROFILE.lock().map(|state| state.0).unwrap_or("studio");
    SOURCES.iter().enumerate().map(|(i, (id, name, plan, account, _))| {
        let (plan, account, used) = match (*id, claude) {
            ("claude", "research") => ("Pro", "research@example.test", 34),
            ("claude", "system") => ("Pro", "local@example.test", 13),
            _ => (*plan, *account, [78, 52, 28][i]),
        };
        let window = |label: &str, used: i64, remaining_seconds: i64, duration_seconds: i64| json!({
            "label": label, "usedPct": used, "remainingPct": 100 - used,
            "resetsAt": now.timestamp() + remaining_seconds, "windowSeconds": duration_seconds,
        });
        let mut status = json!({
            "id": id, "displayName": name, "planName": plan, "accountLabel": account,
            "lastUpdated": now.timestamp(), "sourceLabel": "Demo",
            "windows": [
                window("5h", used, [5400, 7200, 13800][i], 18000),
                window("Weekly", [39, 64, 21][i], [187200, 374400, 453600][i], 604800)
            ]
        });
        if *id == "codex" {
            status["codeReviewRemainingPercent"] = json!(68);
        } else if *id == "claude" {
            status["claudeWeb"] = json!({
                "email": account, "organization": "BirdNion Studio",
                "loginMethod": format!("Claude {plan}"),
                "spend": {"used": 5.25, "limit": 20.0, "currency": "USD"}
            });
        }
        status
    }).collect()
}

fn report(source: &str, now: DateTime<Local>) -> Option<UsageReport> {
    let index = SOURCES.iter().position(|(id, ..)| *id == source)?;
    let model = SOURCES[index].4;
    let daily: Vec<_> = (0..120)
        .rev()
        .map(|ago| {
            let date = now.date_naive() - Duration::days(ago);
            let seed = (date.num_days_from_ce() as usize * 17 + index * 11) % 43;
            let weekend = matches!(date.weekday(), Weekday::Sat | Weekday::Sun);
            let tokens = if ago != 0 && (seed < 6 || (weekend && seed < 24)) {
                0
            } else {
                (seed as i64 + 4) * 12700 * (3 - index as i64)
            };
            let usd = tokens as f64 / (84000.0 + index as f64 * 18000.0);
            DailyUsage {
                date: date.to_string(),
                usd,
                tokens,
                models: if tokens == 0 {
                    vec![]
                } else {
                    vec![DailyModel {
                        name: model.into(),
                        usd,
                        tokens,
                    }]
                },
            }
        })
        .collect();
    let today = &daily[119];
    let hourly = (0..24)
        .rev()
        .map(|ago| {
            let hour = now - Duration::hours(ago);
            HourlyUsage {
                hour: hour.format("%Y-%m-%dT%H:00").to_string(),
                usd: today.usd / 24.0,
                tokens: today.tokens / 24,
            }
        })
        .collect();
    Some(UsageReport {
        today_usd: today.usd,
        today_tokens: today.tokens,
        last30_usd: daily[90..].iter().map(|day| day.usd).sum(),
        last30_tokens: daily[90..].iter().map(|day| day.tokens).sum(),
        daily,
        hourly,
        top_model: Some(model.into()),
        included: true,
        live: true,
        scanned_at: Some(now.timestamp_millis()),
        ..UsageReport::default()
    })
}

fn insights(args: &Value, now: DateTime<Local>) -> Value {
    let days = args["days"]
        .as_u64()
        .filter(|n| matches!(n, 1 | 7 | 30 | 90))
        .unwrap_or(30) as usize;
    let reports = SOURCES.map(|(id, ..)| report(id, now).expect("demo source"));
    let totals = |rows: &[DailyUsage]| {
        (
            rows.iter().map(|d| d.usd).sum::<f64>(),
            rows.iter().map(|d| d.tokens).sum::<i64>(),
        )
    };
    let projects: Vec<_> = ["Studio Dashboard", "Build Monitor", "Notebook Lab"]
        .iter()
        .enumerate()
        .map(|(i, name)| {
            let (usd, tokens) = totals(&reports[i].daily[120 - days..]);
            json!({
                "projectKey": format!("demo-{i}"), "displayName": name, "source": SOURCES[i].0,
                "capability": "exact", "isUnknown": false, "usd": usd, "tokens": tokens,
            })
        })
        .collect();
    let weekly = |start| {
        reports
            .iter()
            .map(|report| totals(&report.daily[start..start + 7]))
            .fold((0.0, 0), |(usd, tokens), (cost, count)| {
                (usd + cost, tokens + count)
            })
    };
    let (current_usd, current_tokens) = weekly(113);
    let (previous_usd, previous_tokens) = weekly(106);
    let (usd, tokens) = totals(&reports[0].daily[113..]);
    let selected = projects
        .iter()
        .position(|p| p["projectKey"] == args["projectKey"])
        .map(|i| {
            let (usd, tokens) = totals(&reports[i].daily[120 - days..]);
            json!({
                "project": projects[i], "daily": reports[i].daily[120 - days..],
                "models": [{"name": SOURCES[i].4, "usd": usd, "tokens": tokens}],
            })
        });
    json!({
        "days": days, "projects": projects, "selectedProject": selected,
        "overview": {
            "current7Usd": current_usd, "previous7Usd": previous_usd,
            "current7Tokens": current_tokens, "previous7Tokens": previous_tokens,
            "changePct": (current_usd / previous_usd - 1.0) * 100.0,
            "topProject": projects[0],
            "topSource": {"source": "claude", "usd": usd, "tokens": tokens},
            "topModel": {"source": "claude", "name": SOURCES[0].4, "usd": usd, "tokens": tokens},
            "confidence": SOURCES.map(|(source, ..)| json!({"source": source, "state": "live", "scannedAt": now.timestamp_millis()}))
        }
    })
}

fn response(command: &str, args: &Value, now: DateTime<Local>) -> Result<Value, &'static str> {
    Ok(match command {
        "get_settings" => settings(),
        "display_currency_rates" => json!({}),
        "get_agent_settings" => match args["agent"].as_str() {
            Some("omp") => json!({"path":"~/.omp/agent/config.yml","sessions":"~/.omp/agent/sessions",
                "values":{"default":"anthropic/claude-sonnet","plan":"openai/gpt-5.4","prewalkEnabled":true,"prewalkTarget":"plan"}}),
            Some("pi") => json!({"path":"~/.pi/agent/settings.json","sessions":"~/.pi/agent/sessions",
                "values":{"defaultProvider":"anthropic","defaultModel":"claude-sonnet","defaultThinkingLevel":"high","hideThinkingBlock":true,"theme":"dark","lastChangelogVersion":"0.84.2"}}),
            _ => return Err("Unknown coding agent"),
        },
        "save_agent_settings" => return Err("Demo mode does not write agent configuration"),
        "get_hooks" => json!({"enabled": false, "events": [{
            "id":"sample-hook","enabled":true,"event":"quota_low","provider":"claude","threshold":0.8,
            "executable":if cfg!(windows) { r"C:\Tools\quota-alert.exe" } else { "/usr/local/bin/quota-alert" },
            "arguments":["--notify"],"timeoutSeconds":10
        }]}),
        "save_hooks" => return Err("Demo mode does not write or run hooks"),
        "observe_hooks" => Value::Null,
        "kilo_list_organizations" => json!([
            {"id": "studio", "name": "BirdNion Studio"},
            {"id": "research", "name": "BirdNion Research"}
        ]),
        "provider_onboarding_detection" => json!({
            "isReady": SOURCES.iter().any(|(id, ..)| args["id"].as_str() == Some(*id)),
            "source": "Demo"
        }),
        "enabled_local_usage_source_ids" => json!(SOURCES.map(|(id, ..)| id)),
        "provider_statuses" => {
            let all = statuses(now);
            json!(match args["ids"].as_array() {
                Some(ids) => all
                    .into_iter()
                    .filter(|status| ids.contains(&status["id"]))
                    .collect(),
                None => all,
            })
        }
        "test_provider" => statuses(now)
            .into_iter()
            .find(|item| item["id"] == args["id"])
            .unwrap_or(Value::Null),
        "local_agent_usage_report" => {
            json!(report(args["source"].as_str().unwrap_or_default(), now))
        }
        "claude_usage_report"
        | "codex_usage_report"
        | "grok_usage_report"
        | "kiro_usage_report"
        | "omp_usage_report"
        | "pi_usage_report" => json!(report(command.trim_end_matches("_usage_report"), now)),
        "project_insights_report" => insights(args, now),
        "claude_account_action" => {
            let mut state = CLAUDE_PROFILE.lock().map_err(|_| "Demo state unavailable")?;
            match (args["action"].as_str(), args["value"].as_str()) {
                (Some("list" | "refresh"), _) => {}
                (Some("switch"), Some("system")) => state.0 = "system",
                (Some("switch"), Some("studio")) => state.0 = "studio",
                (Some("switch"), Some("research")) => state.0 = "research",
                (Some("resume"), Some("0")) => state.1 = false,
                (Some("resume"), Some("1")) => state.1 = true,
                _ => return Err("This action is unavailable in demo mode"),
            }
            json!({
                "activeId": state.0, "allowResume": state.1, "wrapperCommand": null,
                "wrapperInstalled": true, "backendName": null, "createdId": null,
                "accounts": [
                    {"id": "system", "label": "system", "loggedIn": true,
                     "email": "local@example.test", "orgName": null,
                     "subscriptionType": "pro", "quotaRemaining": 87},
                    {"id": "studio", "label": "Studio", "loggedIn": true,
                     "email": "studio@example.test", "orgName": "Studio",
                     "subscriptionType": "max", "quotaRemaining": 48},
                    {"id": "research", "label": "Research", "loggedIn": true,
                     "email": "research@example.test", "orgName": "Research",
                     "subscriptionType": "team", "quotaRemaining": 12}
                ]
            })
        }
        "codex_active_id" => json!("demo-codex"),
        "codex_accounts_list" => json!({
            "activeId": "demo-codex", "cliId": "demo-codex", "settings": settings(),
            "accounts": [
                {"id": "system", "isSystem": true, "email": "local@example.test"},
                {"id": "demo-codex", "isSystem": false, "email": SOURCES[1].3}
            ],
            "quotaSnapshots": {
                "system": {"label": "5h", "remainingPct": 87, "lastChecked": now.timestamp()},
                "demo-codex": {"label": "5h", "remainingPct": 48, "lastChecked": now.timestamp()}
            }
        }),
        "list_installed_agents" => json!(SOURCES.map(|(id, name, ..)| json!({
            "id": id, "displayName": name, "kind": "cli", "sourceLabel": "Demo",
            "hasQuota": true, "hasCost": true, "hasConfig": false, "cost90dUsd": null
        }))),
        "list_plugin_providers" => json!([]),
        "profile_catalog" => json!({
            "claudeProfiles": [], "codexProfiles": [],
            "proxy": {"running": false, "claudeProfileId": null, "codexProfileId": null}
        }),
        "get_autostart" => json!(false),
        "get_version" => json!(env!("CARGO_PKG_VERSION")),
        "format_storage_bytes" => {
            json!(format!("{} B", args["bytes"].as_u64().unwrap_or_default()))
        }
        "provider_storage" => json!(0),
        "panel_debug"
        | "notify"
        | "check_update"
        | "claude_admin_usage" => Value::Null,
        _ => return Err("This action is unavailable in demo mode"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_fixtures_cover_critical_expired_and_disconnected_quota() {
        let now = Local::now();
        let mut states = sample_statuses(now);
        apply_tray_state(&mut states, "critical", now.timestamp());
        assert_eq!(states[0]["windows"][0]["remainingPct"], 6);
        apply_tray_state(&mut states, "stale", now.timestamp());
        assert!(states.iter().all(|row| row["windows"][0]["resetsAt"].as_i64().unwrap() < now.timestamp()));
        apply_tray_state(&mut states, "disconnected", now.timestamp());
        assert!(states.iter().all(|row| row["error"].is_string() && row["windows"] == json!([])));
    }

    #[test]
    fn demo_quota_usage_and_insights_are_populated_consistently() {
        let now = DateTime::parse_from_rfc3339("2026-10-08T13:00:00Z")
            .unwrap()
            .with_timezone(&Local);
        let status = response("provider_statuses", &json!({"ids": ["codex"]}), now).unwrap();
        assert_eq!(status.as_array().unwrap().len(), 1);
        assert_eq!(status[0]["accountLabel"], "dev@example.test");
        assert_eq!(status[0]["codeReviewRemainingPercent"], 68);
        let claude = response("provider_statuses", &json!({"ids": ["claude"]}), now).unwrap();
        assert_eq!(claude[0]["claudeWeb"]["spend"]["currency"], "USD");
        assert_eq!(status[0]["windows"][0]["resetsAt"], now.timestamp() + 7200);
        for (id, ..) in SOURCES {
            let readiness = response("provider_onboarding_detection", &json!({ "id": id }), now)
                .unwrap();
            assert_eq!(readiness["isReady"], true);
        }
        let usage = report("codex", now).unwrap();
        assert_eq!(usage.daily.len(), 120);
        assert!(usage.daily.iter().any(|day| day.tokens == 0));
        assert_eq!(usage.daily[119].tokens, usage.today_tokens);
        let projects = insights(&json!({"days": 7, "projectKey": "demo-1"}), now);
        assert_eq!(
            projects["selectedProject"]["daily"]
                .as_array()
                .unwrap()
                .len(),
            7
        );
        assert_eq!(projects["selectedProject"]["project"]["source"], "codex");
    }

    #[test]
    fn demo_does_not_dispatch_real_data_mutations() {
        for command in [
            "save_settings",
            "codex_account_switch",
            "codex_account_switch_cli",
            "codex_account_add",
            "codex_account_remove_system",
            "cli_proxy_prepare",
            "set_autostart",
            "unknown",
        ] {
            assert!(!native_window_command(command));
            assert!(response(command, &Value::Null, Local::now()).is_err());
        }
        let now = Local::now();
        for action in ["create", "archive", "wrapper", "add", "login", "remove", "terminal"] {
            assert!(response("claude_account_action", &json!({"action": action}), now).is_err());
        }
        let switch = |value| {
            response("claude_account_action", &json!({"action": "switch", "value": value}), now)
                .unwrap()
        };
        assert_eq!(switch("research")["activeId"], "research");
        assert_eq!(statuses(now)[0]["accountLabel"], "research@example.test");
        assert_eq!(switch("studio")["activeId"], "studio");
    }
}
