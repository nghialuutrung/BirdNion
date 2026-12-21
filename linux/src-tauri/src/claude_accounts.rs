use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;

use crate::platform::{atomic_file, paths};

static LOCK: Mutex<()> = Mutex::new(());
const SYSTEM: &str = "system";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Account {
    id: String,
    label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct State {
    accounts: Vec<Account>,
    active_id: String,
    allow_resume: bool,
    wrapper_command: Option<String>,
}

struct Store(PathBuf);

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn read(path: &Path, limit: usize) -> io::Result<Option<String>> {
    atomic_file::read_regular_file_bounded(path, limit)?
        .map(|data| String::from_utf8(data).map_err(io::Error::other))
        .transpose()
}

fn real_dir(path: &Path) -> bool {
    atomic_file::BoundDirectory::open(path).is_ok()
}

impl Store {
    fn open() -> io::Result<Self> {
        let config = paths::birdnion_config_path()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "No BirdNion config path"))?;
        let parent = config
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let root = std::path::absolute(parent)?.join("claude-profiles");
        match fs::symlink_metadata(&root) {
            Ok(_) if !real_dir(&root) => {
                return Err(io::Error::other("Unsafe Claude profiles directory"))
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        Ok(Self(root))
    }

    fn accounts(&self) -> PathBuf {
        self.0.join("accounts")
    }

    fn account(&self, id: &str) -> Option<PathBuf> {
        if !valid_id(id) {
            return None;
        }
        let path = self.accounts().join(id);
        (real_dir(&self.0) && real_dir(&self.accounts()) && real_dir(&path)).then_some(path)
    }

    fn active(&self) -> io::Result<String> {
        Ok(read(&self.0.join("active"), 32)?
            .filter(|id| self.account(id).is_some())
            .unwrap_or_else(|| SYSTEM.into()))
    }

    fn wrapper(&self) -> PathBuf {
        self.0.join(if cfg!(windows) {
            "birdnion-claude.ps1"
        } else {
            "birdnion-claude.sh"
        })
    }

    fn state(&self) -> io::Result<State> {
        let mut accounts = vec![Account {
            id: SYSTEM.into(),
            label: SYSTEM.into(),
        }];
        match fs::read_dir(self.accounts()) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    let id = entry.file_name().to_string_lossy().into_owned();
                    if let Some(path) = self.account(&id) {
                        if let Some(label) = read(&path.join("birdnion-label"), 512)? {
                            accounts.push(Account { id, label });
                        }
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        accounts[1..].sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.id.cmp(&b.id)));
        let wrapper = self.wrapper();
        let wrapper_command = wrapper.is_file().then(|| {
            let path = wrapper.to_string_lossy();
            if cfg!(windows) {
                format!(". '{}'", path.replace('\'', "''"))
            } else {
                format!(". {}", shell_quote(&path))
            }
        });
        Ok(State {
            accounts,
            active_id: self.active()?,
            allow_resume: read(&self.0.join("allow-resume"), 1)?.as_deref() == Some("1"),
            wrapper_command,
        })
    }

    fn create(&self, label: &str, shared: &Path) -> io::Result<String> {
        let label = label.trim();
        if label.is_empty() || label.len() > 120 || label.chars().any(char::is_control) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid account name",
            ));
        }
        let mut random = [0; 16];
        getrandom::getrandom(&mut random).map_err(|err| io::Error::other(err.to_string()))?;
        let id: String = random.iter().map(|b| format!("{b:02x}")).collect();
        atomic_file::ensure_private_directory(&self.0)?;
        if !real_dir(&self.0) {
            return Err(io::Error::other("Unsafe Claude profiles directory"));
        }
        atomic_file::ensure_private_directory(&self.accounts())?;
        if !real_dir(&self.accounts()) {
            return Err(io::Error::other("Unsafe Claude accounts directory"));
        }
        let path = self.accounts().join(&id);
        fs::create_dir(&path)?;
        let result = (|| {
            atomic_file::ensure_private_directory(&path)?;
            for name in ["projects", "file-history"] {
                let target = shared.join(name);
                fs::create_dir_all(&target)?;
                link_directory(&target, &path.join(name))?;
            }
            let history = shared.join("history.jsonl");
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&history)
            {
                Ok(_) => {}
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
            link_history(&history, &path.join("history.jsonl"))?;
            atomic_file::write_private_atomic(&path.join("birdnion-label"), label.as_bytes())
        })();
        if let Err(err) = result {
            let _ = fs::remove_dir_all(&path);
            return Err(err);
        }
        Ok(id)
    }

    fn switch(&self, id: &str) -> io::Result<()> {
        if id != SYSTEM && self.account(id).is_none() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Unknown Claude account",
            ));
        }
        atomic_file::write_private_atomic(&self.0.join("active"), id.as_bytes())
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[cfg(unix)]
fn link_directory(target: &Path, path: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, path)
}

#[cfg(windows)]
fn link_directory(target: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    let system = std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("No SystemRoot"))?;
    let status = std::process::Command::new(PathBuf::from(system)
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:BIRDNION_LINK -Target $env:BIRDNION_TARGET | Out-Null"])
        .env("BIRDNION_LINK", path)
        .env("BIRDNION_TARGET", target)
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other("Cannot share Claude history directory"))
    }
}

#[cfg(unix)]
fn link_history(target: &Path, path: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, path)
}

#[cfg(windows)]
fn link_history(target: &Path, path: &Path) -> io::Result<()> {
    fs::hard_link(target, path)
}

pub(crate) fn active_directory() -> io::Result<Option<PathBuf>> {
    let store = Store::open()?;
    let id = store.active()?;
    Ok(store.account(&id))
}

pub(crate) fn label(profile: &Path) -> Option<String> {
    read(&profile.join("birdnion-label"), 512).ok().flatten()
}

pub(crate) fn action(action: &str, value: &str) -> io::Result<State> {
    let _guard = LOCK
        .lock()
        .map_err(|_| io::Error::other("Claude account store lock poisoned"))?;
    let store = Store::open()?;
    match action {
        "list" => {}
        "create" => {
            let home = paths::user_home_from(&paths::current_env(), paths::Platform::current())
                .ok_or_else(|| io::Error::other("No home directory"))?;
            let id = store.create(value, &home.join(".claude"))?;
            store.switch(&id)?;
        }
        "switch" => store.switch(value)?,
        "archive" => {
            let account = store
                .account(value)
                .ok_or_else(|| io::Error::other("Unknown managed account"))?;
            let archive = store.0.join("archive");
            atomic_file::ensure_private_directory(&archive)?;
            if !real_dir(&archive) {
                return Err(io::Error::other("Unsafe Claude archive directory"));
            }
            if store.active()? == value {
                store.switch(SYSTEM)?;
            }
            fs::rename(account, archive.join(value))?;
        }
        "resume" if matches!(value, "0" | "1") => {
            atomic_file::write_private_atomic(&store.0.join("allow-resume"), value.as_bytes())?;
        }
        "wrapper" => {
            let script = if cfg!(windows) {
                include_str!("claude_account_wrapper.ps1").to_string()
            } else {
                format!(
                    "_birdnion_claude_root={}\n{}",
                    shell_quote(&store.0.to_string_lossy()),
                    include_str!("claude_account_wrapper.sh")
                )
            };
            atomic_file::write_private_atomic(&store.wrapper(), script.as_bytes())?;
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unknown Claude account action",
            ))
        }
    }
    store.state()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_share_projects_but_not_login_and_switch_persists() {
        let root = std::env::temp_dir().join(format!(
            "birdnion claude {} {}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(root.clone());
        let store = Store(root.join("store"));
        let shared = root.join("default");
        assert_eq!(store.active().unwrap(), SYSTEM);
        assert!(!store.state().unwrap().allow_resume);
        assert!(store.create("", &shared).is_err());
        assert!(store.switch("../default").is_err());
        let first = store.create("Studio", &shared).unwrap();
        let second = store.create("Research", &shared).unwrap();
        let studio = store.account(&first).unwrap();
        let research = store.account(&second).unwrap();
        fs::write(studio.join("projects/session.jsonl"), "sample session").unwrap();
        assert_eq!(
            fs::read_to_string(research.join("projects/session.jsonl")).unwrap(),
            "sample session"
        );
        fs::write(studio.join(".credentials.json"), "{}").unwrap();
        assert!(!research.join(".credentials.json").exists());
        store.switch(&first).unwrap();
        assert_eq!(Store(store.0.clone()).state().unwrap().active_id, first);
        store.switch(SYSTEM).unwrap();
        assert_eq!(store.state().unwrap().active_id, SYSTEM);
        assert_eq!(store.state().unwrap().accounts.len(), 3);
    }
}
