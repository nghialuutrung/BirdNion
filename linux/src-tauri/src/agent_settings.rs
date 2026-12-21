use crate::platform::{
    atomic_file::{
        read_regular_file_bounded, write_private_atomic, write_private_json_atomic_if_matches_at,
        BoundDirectory, ConditionalWriteOutcome,
    },
    paths::{current_env, platform_env, user_home_from, Platform},
};
use serde_json::{json, Map, Value};
use std::{
    path::{Component, PathBuf},
    sync::Mutex,
};

static OMP_WRITE: Mutex<()> = Mutex::new(());
const MAX_BYTES: usize = 1024 * 1024;

fn locations(agent: &str) -> Result<(PathBuf, PathBuf), String> {
    let env = current_env();
    let platform = Platform::current();
    let value = |key| platform_env(&env, key, platform);
    let home = || user_home_from(&env, platform).ok_or("User home not found");
    let (dir, sessions, file) = match agent {
        "omp" => {
            let base = match value("PI_CONFIG_DIR") {
                Some(dir) => PathBuf::from(dir),
                None => home()?.join(".omp"),
            };
            let dir = if let Some(profile) = value("OMP_PROFILE").or_else(|| value("PI_PROFILE")) {
                let profile = profile.to_string_lossy();
                let path = std::path::Path::new(profile.trim());
                if !matches!(
                    path.components().collect::<Vec<_>>().as_slice(),
                    [Component::Normal(_)]
                ) {
                    return Err("Invalid OMP profile name".into());
                }
                base.join("profiles").join(path).join("agent")
            } else {
                base.join("agent")
            };
            let sessions = value("PI_CODING_AGENT_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| dir.clone())
                .join("sessions");
            (dir, sessions, "config.yml")
        }
        "pi" => {
            let dir = match value("PI_CODING_AGENT_DIR") {
                Some(dir) => PathBuf::from(dir),
                None => home()?.join(".pi").join("agent"),
            };
            let sessions = value("PI_CODING_AGENT_SESSION_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| dir.join("sessions"));
            (dir, sessions, "settings.json")
        }
        _ => return Err("Unknown coding agent".into()),
    };
    if !dir.is_absolute() {
        return Err("Agent configuration path must be absolute".into());
    }
    Ok((dir.join(file), sessions))
}

const ROLES: &[(&str, &str)] = &[
    ("default", "default"),
    ("plan", "plan"),
    ("slow", "slow"),
    ("smol", "smol"),
    ("task", "task"),
    ("advisor", "advisor"),
];
const PREWALK: &[(&str, &str)] = &[
    ("enabled", "prewalkEnabled"),
    ("target", "prewalkTarget"),
    ("into", "prewalkTarget"),
];

fn scalar(raw: &str) -> Result<String, String> {
    let raw = raw.trim();
    if raw.starts_with('"') {
        let end = raw
            .char_indices()
            .skip(1)
            .scan(false, |escaped, (index, ch)| {
                let closing = ch == '"' && !*escaped;
                *escaped = ch == '\\' && !*escaped;
                Some(closing.then_some(index))
            })
            .flatten()
            .next()
            .ok_or("Invalid quoted OMP value")?;
        let tail = raw[end + 1..].trim();
        if !tail.is_empty() && !tail.starts_with('#') {
            return Err("Unsupported OMP value".into());
        }
        return serde_json::from_str(&raw[..=end])
            .map_err(|_| "Unsupported quoted OMP value".into());
    }
    if let Some(quoted) = raw.strip_prefix('\'') {
        let mut result = String::new();
        let mut chars = quoted.char_indices().peekable();
        while let Some((i, ch)) = chars.next() {
            if ch == '\'' {
                if chars.peek().is_some_and(|(_, next)| *next == '\'') {
                    chars.next();
                } else {
                    let tail = quoted[i + 1..].trim();
                    return if tail.is_empty() || tail.starts_with('#') {
                        Ok(result)
                    } else {
                        Err("Unsupported OMP value".into())
                    };
                }
            }
            result.push(ch);
        }
        return Err("Invalid quoted OMP value".into());
    }
    if raw.starts_with(['[', '{', '|', '>', '&', '*', '!']) {
        return Err("OMP fields must use simple scalar values".into());
    }
    Ok(raw
        .split_once(" #")
        .map_or(raw, |(value, _)| value)
        .trim()
        .to_string())
}

fn omp_section(
    lines: &mut Vec<String>,
    section: &str,
    fields: &[(&str, &str)],
    updates: Option<&Map<String, Value>>,
    values: &mut Map<String, Value>,
) -> Result<(), String> {
    let mut starts = lines.iter().enumerate().filter_map(|(i, line)| {
        let (key, raw) = line.split_once(':')?;
        (key.trim_end() == section).then_some((i, raw.trim()))
    });
    let start = if let Some((i, raw)) = starts.next() {
        if starts.next().is_some() || (!raw.is_empty() && !raw.starts_with('#')) {
            return Err(format!(
                "OMP section {section} must be a single block mapping"
            ));
        }
        i
    } else {
        if !updates.is_some_and(|edit| fields.iter().any(|(_, key)| edit.contains_key(*key))) {
            return Ok(());
        }
        lines.push(format!("{section}:"));
        lines.len() - 1
    };
    let boundary =
        |line: &str| !line.starts_with([' ', '\t']) && !line.is_empty() && !line.starts_with('#');
    let end = (start + 1..lines.len())
        .find(|&i| boundary(&lines[i]))
        .unwrap_or(lines.len());
    let live = |line: &str| !line.trim().is_empty() && !line.trim_start().starts_with('#');
    let indent = lines[start + 1..end]
        .iter()
        .filter(|line| live(line))
        .map(|line| line.len() - line.trim_start_matches(' ').len())
        .min()
        .unwrap_or(2);
    if indent == 0 {
        return Err("Invalid OMP section indentation".into());
    }
    let mut replacements = Vec::new();
    for i in start + 1..end {
        let line = &lines[i];
        let Some((key, raw)) = line.trim_start().split_once(':') else {
            continue;
        };
        if line.len() - line.trim_start_matches(' ').len() != indent {
            continue;
        }
        let Some((_, mapped)) = fields.iter().find(|(field, _)| *field == key.trim_end()) else {
            continue;
        };
        let value = scalar(raw)?;
        if (i + 1..end)
            .find(|&next| live(&lines[next]))
            .is_some_and(|next| {
                lines[next].len() - lines[next].trim_start_matches(' ').len() > indent
            })
        {
            return Err(format!("OMP field {key} is not a simple scalar"));
        }
        if values.contains_key(*mapped) {
            return Err(format!("Duplicate OMP field {mapped}"));
        }
        values.insert(
            (*mapped).into(),
            if *mapped == "prewalkEnabled" {
                match value.to_ascii_lowercase().as_str() {
                    "true" | "1" => json!(true),
                    "false" | "0" => json!(false),
                    _ => return Err("Invalid OMP prewalk toggle".into()),
                }
            } else {
                json!(value)
            },
        );
        if let Some(update) = updates.and_then(|edit| edit.get(*mapped)) {
            if values.get(*mapped) != Some(update) {
                replacements.push((i, format!("{}{key}: {update}", " ".repeat(indent))));
            }
        }
    }
    for (i, line) in replacements {
        lines[i] = line;
    }
    if let Some(edit) = updates {
        for (offset, (key, value)) in fields
            .iter()
            .filter_map(|(key, mapped)| {
                (*key != "into" && !values.contains_key(*mapped))
                    .then(|| edit.get(*mapped).map(|value| (key, value)))
                    .flatten()
            })
            .enumerate()
        {
            lines.insert(
                end + offset,
                format!("{}{key}: {value}", " ".repeat(indent)),
            );
        }
    }
    Ok(())
}

fn omp_config(
    raw: &str,
    updates: Option<&Map<String, Value>>,
) -> Result<(Map<String, Value>, String), String> {
    let mut lines: Vec<_> = raw.lines().map(str::to_string).collect();
    if lines
        .iter()
        .any(|line| matches!(line.trim(), "---" | "..."))
    {
        return Err("OMP document markers are not supported by this editor".into());
    }
    let mut values = Map::new();
    omp_section(&mut lines, "modelRoles", ROLES, updates, &mut values)?;
    omp_section(&mut lines, "prewalk", PREWALK, updates, &mut values)?;
    let newline = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    Ok((values, lines.join(newline) + newline))
}

const PI_KEYS: &[&str] = &[
    "defaultProvider",
    "defaultModel",
    "defaultThinkingLevel",
    "hideThinkingBlock",
    "theme",
    "lastChangelogVersion",
];

fn validated(agent: &str, updates: &Map<String, Value>) -> Result<(), String> {
    for (key, value) in updates {
        let known = if agent == "pi" {
            PI_KEYS.contains(&key.as_str())
        } else {
            ROLES.iter().chain(PREWALK).any(|(_, field)| *field == key)
        };
        let valid = match key.as_str() {
            "hideThinkingBlock" | "prewalkEnabled" => value.is_boolean(),
            _ => value
                .as_str()
                .is_some_and(|s| s.len() <= 4096 && !s.chars().any(char::is_control)),
        };
        if !known || !valid {
            return Err(format!("Invalid agent field: {key}"));
        }
    }
    Ok(())
}

fn pi_document(raw: Option<&[u8]>) -> Result<Map<String, Value>, String> {
    raw.map(serde_json::from_slice)
        .transpose()
        .map(Option::unwrap_or_default)
        .map_err(|_| "Pi config is not a JSON object".into())
}

#[tauri::command]
pub fn get_agent_settings(agent: String) -> Result<Value, String> {
    let (path, sessions) = locations(&agent)?;
    let bytes = read_regular_file_bounded(&path, MAX_BYTES).map_err(|e| e.to_string())?;
    let values = if agent == "pi" {
        pi_document(bytes.as_deref())?
            .into_iter()
            .filter(|(key, _)| PI_KEYS.contains(&key.as_str()))
            .collect()
    } else {
        omp_config(
            std::str::from_utf8(bytes.as_deref().unwrap_or_default())
                .map_err(|_| "OMP config is not UTF-8")?,
            None,
        )?
        .0
    };
    validated(&agent, &values)?;
    Ok(json!({"path": path, "sessions": sessions, "values": values}))
}

#[tauri::command]
pub fn save_agent_settings(agent: String, values: Map<String, Value>) -> Result<(), String> {
    let (path, _) = locations(&agent)?;
    validated(&agent, &values)?;
    if values.is_empty() {
        return Ok(());
    }
    if agent == "pi" {
        let parent = path.parent().ok_or("Pi config directory missing")?;
        if !parent.exists() {
            crate::platform::atomic_file::ensure_private_directory(parent)
                .map_err(|e| e.to_string())?;
        }
        let dir = BoundDirectory::open(parent).map_err(|e| e.to_string())?;
        let name = path.file_name().ok_or("Pi config filename missing")?;
        let current =
            crate::platform::atomic_file::read_regular_file_bounded_at(&dir, name, MAX_BYTES)
                .map_err(|e| e.to_string())?;
        let mut document = pi_document(current.as_deref())?;
        document.extend(values);
        let contents = serde_json::to_vec_pretty(&document).map_err(|e| e.to_string())?;
        let result = write_private_json_atomic_if_matches_at::<Map<String, Value>>(
            &dir,
            name,
            &contents,
            current.as_deref(),
        )
        .map_err(|e| e.to_string())?;
        if result == ConditionalWriteOutcome::Conflict {
            return Err("Pi config changed; reload and try again".into());
        }
    } else {
        let _guard = OMP_WRITE.lock().map_err(|_| "OMP editor unavailable")?;
        let bytes = read_regular_file_bounded(&path, MAX_BYTES).map_err(|e| e.to_string())?;
        let raw = std::str::from_utf8(bytes.as_deref().unwrap_or_default())
            .map_err(|_| "OMP config is not UTF-8")?;
        let (_, contents) = omp_config(raw, Some(&values))?;
        write_private_atomic(&path, contents.as_bytes()).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn omp_preserves_unrelated_yaml_and_updates_the_existing_alias() {
        let raw = "modelRoles:\r\n    plan: 'openai/gpt'\r\n    other: [&anchor foo]\r\nprewalk:\r\n  into: old\r\notherSection:\r\n  foo: bar # note\r\n";
        let edit =
            json!({"prewalkTarget":"new # literal","prewalkEnabled":true,"plan":"other: model"});
        let (_, updated) = omp_config(raw, edit.as_object()).unwrap();
        assert!(updated.contains("other: [&anchor foo]\r\n"));
        assert!(updated.contains("otherSection:\r\n  foo: bar # note"));
        assert_eq!(Value::Object(omp_config(&updated, None).unwrap().0), edit);
        assert!(omp_config("modelRoles: {plan: value}", None).is_err());
    }

    #[test]
    fn pi_document_preserves_unknown_keys_and_rejects_non_objects() {
        let mut document = pi_document(Some(br#"{"thirdParty":{"enabled":true}}"#)).unwrap();
        document.insert("defaultModel".into(), json!("new"));
        assert_eq!(document["thirdParty"]["enabled"], true);
        assert!(pi_document(Some(b"[]")).is_err());
        assert!(validated("pi", json!({"thirdParty":true}).as_object().unwrap()).is_err());
    }
}
