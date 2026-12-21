use std::sync::Mutex;
use tauri::AppHandle;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut};

const DEFAULT: &str = "Ctrl+Alt+B";
const SETTINGS_KEY: &str = "windowsPopoverShortcut";
static ACTIVE: Mutex<Option<String>> = Mutex::new(None);

fn parse(value: &str) -> Result<Shortcut, String> {
    let shortcut: Shortcut = value.parse().map_err(|_| "Invalid shortcut")?;
    if !shortcut
        .mods
        .intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
    {
        return Err("Use Ctrl, Alt or Win in the shortcut".into());
    }
    Ok(shortcut)
}

pub(super) fn initialize(app: &AppHandle) {
    let configured = (!*crate::demo::ENABLED)
        .then(|| {
            crate::config::load()
                .extra
                .get(SETTINGS_KEY)?
                .as_str()
                .map(str::to_owned)
        })
        .flatten();
    for value in configured.as_deref().into_iter().chain([DEFAULT]) {
        match parse(value).and_then(|shortcut| {
            app.global_shortcut()
                .register(shortcut)
                .map_err(|e| e.to_string())
        }) {
            Ok(()) => {
                *ACTIVE.lock().unwrap() = Some(value.to_owned());
                break;
            }
            Err(error) => eprintln!("Không thể đăng ký phím tắt {value}: {error}"),
        }
    }
}

#[tauri::command]
pub(super) async fn get_popover_shortcut() -> Option<String> {
    ACTIVE.lock().unwrap().clone()
}

#[tauri::command]
pub(super) async fn set_popover_shortcut(app: AppHandle, value: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || rebind(&app, value))
        .await
        .map_err(|error| error.to_string())?
}

fn rebind(app: &AppHandle, value: String) -> Result<(), String> {
    let next = parse(&value)?;
    let mut active = ACTIVE.lock().unwrap();
    let previous = active.as_deref().and_then(|value| parse(value).ok());
    if previous == Some(next) {
        return Ok(());
    }
    let shortcuts = app.global_shortcut();
    shortcuts
        .register(next)
        .map_err(|error| error.to_string())?;
    if let Some(previous) = previous {
        if let Err(error) = shortcuts.unregister(previous) {
            let _ = shortcuts.unregister(next);
            return Err(error.to_string());
        }
    }
    if !*crate::demo::ENABLED {
        if let Err(error) = crate::config::update(|settings| {
            settings
                .extra
                .insert(SETTINGS_KEY.into(), value.clone().into());
            Ok(())
        }) {
            let _ = shortcuts.unregister(next);
            if previous.is_some_and(|previous| shortcuts.register(previous).is_err()) {
                *active = None;
            }
            return Err(error);
        }
    }
    *active = Some(value);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_requires_a_non_shift_modifier() {
        assert!(parse(DEFAULT).is_ok());
        assert!(parse("Super+Shift+F4").is_ok());
        assert!(parse("Shift+A").is_err());
        assert!(parse("Ctrl+NotAKey").is_err());
    }
}
