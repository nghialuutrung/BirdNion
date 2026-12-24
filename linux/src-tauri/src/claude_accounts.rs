//! Claude Code logins BirdNion can switch between: the default `~/.claude`
//! login plus managed config directories. Port of macOS
//! `ClaudeCLIAccountStore` (`ClaudeTokenAccounts.swift`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::platform::{atomic_file, executable, paths, process::OwnedChild};

static LOCK: Mutex<()> = Mutex::new(());
/// Identity of the default login from the last `claude auth status`.
static SYSTEM_IDENTITY: Mutex<Option<Identity>> = Mutex::new(None);
/// Accounts made by `add` whose first login is still pending. Only these may
/// be deleted; every other account keeps its history in the archive.
static NEW_ACCOUNTS: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
static WRAPPER_REFRESHED: AtomicBool = AtomicBool::new(false);

const SYSTEM: &str = "system";
const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const LOGOUT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CLAUDE_JSON: usize = 32 * 1024 * 1024;

/// Session history every account reads and writes in `~/.claude`.
const SHARED_HISTORY: [&str; 2] = ["projects", "file-history"];
/// Settings stay shared too (only the login and `.claude.json` are per
/// account), so switching never looks like a fresh Claude Code install.
const SHARED_DIRECTORIES: [&str; 6] = [
    "agents",
    "commands",
    "skills",
    "plugins",
    "hooks",
    "output-styles",
];
const SHARED_FILES: [&str; 4] = [
    "settings.json",
    "CLAUDE.md",
    "keybindings.json",
    "statusline.sh",
];

const RC_START: &str = "# >>> BirdNion Claude account >>>";
const RC_END: &str = "# <<< BirdNion Claude account <<<";
/// Returned when PowerShell refuses to run profile scripts. The UI explains
/// it; BirdNion never relaxes the execution policy on its own.
const POLICY_ERROR: &str = "execution-policy";

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Identity {
    logged_in: bool,
    email: Option<String>,
    org_name: Option<String>,
    subscription_type: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Account {
    id: String,
    label: String,
    #[serde(flatten)]
    identity: Identity,
    quota_remaining: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct State {
    accounts: Vec<Account>,
    active_id: String,
    allow_resume: bool,
    wrapper_command: Option<String>,
    /// The shell startup file loads the wrapper, so `claude` in a terminal
    /// follows the selected account.
    wrapper_installed: bool,
    /// Custom Claude Code backend; accounts have no effect while it is set.
    backend_name: Option<String>,
    /// Set by `add`: the account whose login should start next.
    created_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    remaining_pct: i32,
    last_checked: i64,
}

struct Store(PathBuf);

/// One shell startup file that can load the wrapper.
struct StartupFile {
    path: PathBuf,
    /// Created when missing; otherwise only an existing file is touched.
    create: bool,
}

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

fn read_json(path: &Path, limit: usize) -> Option<Value> {
    serde_json::from_str(&read(path, limit).ok()??).ok()
}

fn real_dir(path: &Path) -> bool {
    atomic_file::BoundDirectory::open(path).is_ok()
}

fn lock() -> io::Result<MutexGuard<'static, ()>> {
    LOCK.lock()
        .map_err(|_| io::Error::other("Claude account store lock poisoned"))
}

fn new_accounts() -> MutexGuard<'static, HashSet<String>> {
    NEW_ACCOUNTS.lock().unwrap_or_else(|err| err.into_inner())
}

fn home() -> io::Result<PathBuf> {
    paths::user_home_from(&paths::current_env(), paths::Platform::current())
        .ok_or_else(|| io::Error::other("No home directory"))
}

fn shared_root() -> io::Result<PathBuf> {
    Ok(home()?.join(".claude"))
}

fn unknown_account() -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, "Unknown Claude account")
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

    /// Managed accounts as `(id, directory, label)`, oldest first. The label
    /// file is written once, so its timestamp is the account's age.
    fn managed(&self) -> io::Result<Vec<(String, PathBuf, String)>> {
        let mut found = Vec::new();
        match fs::read_dir(self.accounts()) {
            Ok(entries) => {
                for entry in entries {
                    let id = entry?.file_name().to_string_lossy().into_owned();
                    let Some(path) = self.account(&id) else {
                        continue;
                    };
                    let label_path = path.join("birdnion-label");
                    if let Some(label) = read(&label_path, 512)? {
                        let created = fs::metadata(&label_path).and_then(|meta| meta.modified()).ok();
                        found.push((created, id, path, label));
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        found.sort_by(|a, b| (a.0, &a.1).cmp(&(b.0, &b.1)));
        Ok(found
            .into_iter()
            .map(|(_, id, path, label)| (id, path, label))
            .collect())
    }

    fn active(&self) -> io::Result<String> {
        Ok(read(&self.0.join("active"), 32)?
            .filter(|id| self.account(id).is_some())
            .unwrap_or_else(|| SYSTEM.into()))
    }

    fn wrapper(&self) -> PathBuf {
        self.0.join(wrapper_name())
    }

    fn state(&self, startup: &[StartupFile]) -> io::Result<State> {
        let snapshots = self.snapshots();
        let account = |id: String, label: String, identity: Identity| Account {
            // A signed-out account's last snapshot is stale, not current.
            quota_remaining: identity
                .logged_in
                .then(|| snapshots.get(&id).map(|snapshot| snapshot.remaining_pct))
                .flatten(),
            id,
            label,
            identity,
        };
        let mut accounts = vec![account(SYSTEM.into(), SYSTEM.into(), system_identity())];
        for (id, path, label) in self.managed()? {
            let identity = managed_identity(&path);
            accounts.push(account(id, label, identity));
        }
        let wrapper = self.wrapper();
        let wrapper_command = wrapper.is_file().then(|| {
            let path = wrapper.to_string_lossy();
            if cfg!(windows) {
                format!(". {}", powershell_quote(&path))
            } else {
                format!(". {}", shell_quote(&path))
            }
        });
        Ok(State {
            accounts,
            active_id: self.active()?,
            allow_resume: read(&self.0.join("allow-resume"), 1)?.as_deref() == Some("1"),
            wrapper_command,
            wrapper_installed: startup.iter().any(|file| loads_wrapper(&file.path)),
            backend_name: home()
                .ok()
                .and_then(|home| read_json(&home.join(".claude/settings.json"), MAX_CLAUDE_JSON))
                .and_then(|settings| custom_backend_name(&settings)),
            created_id: None,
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
        self.add(label, shared)
    }

    /// Creates an empty config directory. The login itself happens in a
    /// terminal through Anthropic's own flow. An empty label means the
    /// account is named by its email once it signs in.
    fn add(&self, label: &str, shared: &Path) -> io::Result<String> {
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
            let mut links = Vec::new();
            for name in SHARED_HISTORY {
                let target = shared.join(name);
                fs::create_dir_all(&target)?;
                links.push((target, path.join(name)));
            }
            links.extend(missing_directories(&path, shared));
            link_directories(&links)?;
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
            link_shared_config(&path, shared);
            atomic_file::write_private_atomic(&path.join("birdnion-label"), label.as_bytes())
        })();
        if let Err(err) = result {
            let _ = delete_profile(&path);
            return Err(err);
        }
        Ok(id)
    }

    fn switch(&self, id: &str) -> io::Result<()> {
        if id != SYSTEM && self.account(id).is_none() {
            return Err(unknown_account());
        }
        atomic_file::write_private_atomic(&self.0.join("active"), id.as_bytes())
    }

    /// Takes a managed account off the list. Its directory moves into the
    /// archive in one rename, so its files stay readable and a failure keeps
    /// the account listed. Falls back to the default login when the account
    /// was active: switched before the move, so the wrapper never launches
    /// into a missing directory, and switched back if the move fails.
    fn archive(&self, id: &str) -> io::Result<PathBuf> {
        let account = self.account(id).ok_or_else(unknown_account)?;
        let archive = self.0.join("archive");
        atomic_file::ensure_private_directory(&archive)?;
        if !real_dir(&archive) {
            return Err(io::Error::other("Unsafe Claude archive directory"));
        }
        let was_active = self.active()? == id;
        if was_active {
            self.switch(SYSTEM)?;
        }
        let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%SZ");
        let destination = archive.join(format!("{id}-{stamp}"));
        if let Err(err) = fs::rename(account, &destination) {
            if was_active {
                let _ = self.switch(id);
            }
            return Err(err);
        }
        let mut snapshots = self.snapshots();
        if snapshots.remove(id).is_some() {
            let _ = self.save_snapshots(&snapshots);
        }
        Ok(destination)
    }

    fn snapshots(&self) -> HashMap<String, Snapshot> {
        read(&self.0.join("quota.json"), 1024 * 1024)
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default()
    }

    fn save_snapshots(&self, snapshots: &HashMap<String, Snapshot>) -> io::Result<()> {
        let json = serde_json::to_vec(snapshots).map_err(io::Error::other)?;
        atomic_file::write_private_atomic(&self.0.join("quota.json"), &json)
    }

    fn write_wrapper(&self) -> io::Result<()> {
        let script = if cfg!(windows) {
            include_str!("claude_account_wrapper.ps1").to_string()
        } else {
            format!(
                "_birdnion_claude_root={}\n{}",
                shell_quote(&self.0.to_string_lossy()),
                include_str!("claude_account_wrapper.sh")
            )
        };
        atomic_file::write_private_atomic(&self.wrapper(), script.as_bytes())
    }

    /// Startup-file lines that load the wrapper, and do nothing once
    /// BirdNion's files are gone.
    fn startup_block(&self) -> String {
        let wrapper = self.wrapper();
        if cfg!(windows) {
            // Windows PowerShell reads a profile without a BOM as ANSI, so
            // keep a non-ASCII user name out of the file where possible.
            let path = std::env::var_os("APPDATA")
                .and_then(|root| {
                    let relative = wrapper.strip_prefix(root).ok()?.to_string_lossy().into_owned();
                    Some(format!("(Join-Path $env:APPDATA {})", powershell_quote(&relative)))
                })
                .unwrap_or_else(|| powershell_quote(&wrapper.to_string_lossy()));
            format!(
                "{RC_START}\r\n$birdnionClaude = {path}\r\n\
                 if (Test-Path -LiteralPath $birdnionClaude) {{ . $birdnionClaude }}\r\n{RC_END}"
            )
        } else {
            let path = shell_quote(&wrapper.to_string_lossy());
            format!("{RC_START}\n[ -f {path} ] && . {path}\n{RC_END}")
        }
    }
}

fn wrapper_name() -> &'static str {
    if cfg!(windows) {
        "birdnion-claude.ps1"
    } else {
        "birdnion-claude.sh"
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn powershell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

// MARK: - Shared files

fn missing_directories(profile: &Path, shared: &Path) -> Vec<(PathBuf, PathBuf)> {
    SHARED_DIRECTORIES
        .iter()
        .map(|name| (shared.join(name), profile.join(name)))
        .filter(|(target, link)| target.is_dir() && fs::symlink_metadata(link).is_err())
        .collect()
}

/// Best effort: a setting that cannot be shared never blocks an account.
fn link_shared_config(profile: &Path, shared: &Path) {
    let _ = link_directories(&missing_directories(profile, shared));
    for name in SHARED_FILES {
        let target = shared.join(name);
        if target.is_file() {
            let _ = share_file(&target, profile, name);
        }
    }
}

#[cfg(unix)]
fn link_directories(links: &[(PathBuf, PathBuf)]) -> io::Result<()> {
    links
        .iter()
        .try_for_each(|(target, link)| std::os::unix::fs::symlink(target, link))
}

/// Junctions need no privilege, unlike symbolic links. One PowerShell run
/// makes them all; `|` and line breaks cannot occur in a Windows path.
#[cfg(windows)]
fn link_directories(links: &[(PathBuf, PathBuf)]) -> io::Result<()> {
    if links.is_empty() {
        return Ok(());
    }
    let list = links
        .iter()
        .map(|(target, link)| format!("{}|{}", link.display(), target.display()))
        .collect::<Vec<_>>()
        .join("\n");
    let status = hidden(Command::new(windows_powershell()?))
        .args(["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; foreach ($pair in $env:BIRDNION_LINKS -split '\\n') { $link, $target = $pair -split '\\|'; New-Item -ItemType Junction -Path $link -Target $target | Out-Null }"])
        .env("BIRDNION_LINKS", list)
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

#[cfg(unix)]
fn share_file(target: &Path, profile: &Path, name: &str) -> io::Result<()> {
    let link = profile.join(name);
    if fs::symlink_metadata(&link).is_ok() {
        return Ok(());
    }
    std::os::unix::fs::symlink(target, link)
}

/// A symbolic link where Windows allows one (Developer Mode), else a copy
/// that later calls keep up to date.
#[cfg(windows)]
fn share_file(target: &Path, profile: &Path, name: &str) -> io::Result<()> {
    let link = profile.join(name);
    match fs::symlink_metadata(&link) {
        Ok(meta) if meta.file_type().is_symlink() => return Ok(()),
        Ok(_) => {}
        Err(_) => {
            if std::os::windows::fs::symlink_file(target, &link).is_ok() {
                return Ok(());
            }
        }
    }
    copy_shared_file(target, profile, name)
}

/// Copies `target` into the profile and remembers what was copied. A copy the
/// account changed itself no longer matches that record and is left alone.
#[cfg(any(windows, test))]
fn copy_shared_file(target: &Path, profile: &Path, name: &str) -> io::Result<()> {
    use sha2::{Digest, Sha256};
    let digest = |data: &[u8]| hex::encode(Sha256::digest(data));
    let copy = profile.join(name);
    let record = profile.join(format!("birdnion-shared-{name}"));
    let shared = fs::read(target)?;
    let recorded = read(&record, 64)?;
    match fs::read(&copy) {
        Ok(own) if own == shared => {}
        Ok(own) if recorded.as_deref() != Some(digest(&own).as_str()) => return Ok(()),
        _ => atomic_file::write_private_atomic(&copy, &shared)?,
    }
    let current = digest(&shared);
    if recorded.as_deref() == Some(current.as_str()) {
        return Ok(());
    }
    atomic_file::write_private_atomic(&record, current.as_bytes())
}

/// Deletes a profile directory. The links into `~/.claude` are taken out
/// first and checked, so the recursive delete can never reach shared history.
fn delete_profile(profile: &Path) -> io::Result<()> {
    let links = || -> io::Result<Vec<PathBuf>> {
        let mut found = Vec::new();
        for entry in fs::read_dir(profile)? {
            let entry = entry?;
            if fs::symlink_metadata(entry.path())?.file_type().is_symlink() {
                found.push(entry.path());
            }
        }
        Ok(found)
    };
    for link in links()? {
        // Removes the link itself; a junction counts as a directory.
        fs::remove_file(&link).or_else(|_| fs::remove_dir(&link))?;
    }
    if !links()?.is_empty() {
        return Err(io::Error::other("Claude profile still links to shared history"));
    }
    fs::remove_dir_all(profile)
}

// MARK: - Identity (claude auth status)

fn managed_identity(profile: &Path) -> Identity {
    read(&profile.join("birdnion-identity.json"), 64 * 1024)
        .ok()
        .flatten()
        .and_then(|json| serde_json::from_str(&json).ok())
        // Never checked yet: signed in when Claude Code stored a login here.
        .unwrap_or_else(|| Identity {
            logged_in: profile.join(".credentials.json").is_file(),
            ..Default::default()
        })
}

fn system_identity() -> Identity {
    let cached = SYSTEM_IDENTITY
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .clone();
    cached.unwrap_or_else(|| Identity {
        logged_in: true,
        ..config_identity().unwrap_or_default()
    })
}

/// The account the default login last belonged to, read from
/// `~/.claude.json`. Claude Code keeps this record after its token is
/// cleared, so a signed-out default login can still be named.
fn config_identity() -> Option<Identity> {
    let json = read_json(&home().ok()?.join(".claude.json"), MAX_CLAUDE_JSON)?;
    let account = json.get("oauthAccount")?;
    let email = account.get("emailAddress")?.as_str()?.trim();
    (!email.is_empty()).then(|| Identity {
        email: Some(email.into()),
        org_name: account
            .get("organizationName")
            .and_then(Value::as_str)
            .map(str::to_owned),
        ..Default::default()
    })
}

/// `claude auth status --json` output; also printed, with a failing exit
/// code, when signed out.
fn parse_auth_status(output: &str) -> Option<Identity> {
    let json = &output[output.find('{')?..];
    let value = serde_json::Deserializer::from_str(json)
        .into_iter::<Value>()
        .next()?
        .ok()?;
    value.get("loggedIn")?.as_bool()?;
    serde_json::from_value(value).ok()
}

/// A signed-out account keeps the name it was last known by.
fn merged_identity(previous: Identity, status: Identity) -> Identity {
    if !status.logged_in {
        return Identity {
            logged_in: false,
            ..previous
        };
    }
    Identity {
        logged_in: true,
        email: status.email.or(previous.email),
        org_name: status.org_name.or(previous.org_name),
        subscription_type: status.subscription_type.or(previous.subscription_type),
    }
}

/// Re-reads the login of every account (or just `only`) and stores what
/// changed. The checks run without the store lock: they take seconds, and an
/// account removed meanwhile must stay removed.
fn refresh(only: &str) -> io::Result<()> {
    let shared = shared_root()?;
    let targets: Vec<(String, Option<PathBuf>)> = {
        let _guard = lock()?;
        std::iter::once((SYSTEM.to_string(), None))
            .chain(
                Store::open()?
                    .managed()?
                    .into_iter()
                    .map(|(id, path, _)| (id, Some(path))),
            )
            .filter(|(id, _)| only.is_empty() || only == id.as_str())
            .collect()
    };
    let binary = claude_binary();
    std::thread::scope(|scope| {
        for (id, profile) in &targets {
            let (binary, shared) = (binary.as_deref(), shared.as_path());
            scope.spawn(move || {
                if let Some(profile) = profile {
                    link_shared_config(profile, shared);
                }
                let status = binary
                    .and_then(|binary| {
                        let mut command = claude_command(binary, profile.as_deref());
                        command.args(["auth", "status", "--json"]);
                        output_within(command, STATUS_TIMEOUT)
                    })
                    .and_then(|output| parse_auth_status(&output));
                if let Some(status) = status {
                    let _ = save_identity(id, status);
                }
            });
        }
    });
    Ok(())
}

fn save_identity(id: &str, status: Identity) -> io::Result<()> {
    let _guard = lock()?;
    if id == SYSTEM {
        let identity = merged_identity(system_identity(), status);
        *SYSTEM_IDENTITY.lock().unwrap_or_else(|err| err.into_inner()) = Some(identity);
        return Ok(());
    }
    let profile = Store::open()?.account(id).ok_or_else(unknown_account)?;
    let previous = managed_identity(&profile);
    let identity = merged_identity(previous.clone(), status);
    let path = profile.join("birdnion-identity.json");
    if identity == previous && path.is_file() {
        return Ok(());
    }
    let json = serde_json::to_vec(&identity).map_err(io::Error::other)?;
    atomic_file::write_private_atomic(&path, &json)
}

/// Name of a non-Anthropic backend in `~/.claude/settings.json` (proxy host,
/// or "API key"), `None` for the official subscription login.
fn custom_backend_name(settings: &Value) -> Option<String> {
    let env = &settings["env"];
    let host = env["ANTHROPIC_BASE_URL"]
        .as_str()
        .and_then(|base| url::Url::parse(base).ok())
        .and_then(|url| url.host_str().map(str::to_owned))
        .filter(|host| !host.is_empty() && !host.ends_with("anthropic.com"));
    if host.is_some() {
        return host;
    }
    let has = |value: &Value| !value.is_null();
    (has(&settings["apiKeyHelper"])
        || has(&env["ANTHROPIC_API_KEY"])
        || has(&env["ANTHROPIC_AUTH_TOKEN"]))
    .then(|| "API key".into())
}

// MARK: - Running Claude Code

/// PATH first, then the native installer's directory: an app started before
/// Claude Code was installed still has the old PATH.
fn claude_binary() -> Option<PathBuf> {
    executable::resolve_executable("claude").or_else(|| {
        let name = if cfg!(windows) { "claude.exe" } else { "claude" };
        Some(home().ok()?.join(".local/bin").join(name)).filter(|path| path.is_file())
    })
}

/// Points a command at one account and drops variables that would override
/// that account's own stored login.
fn use_account(command: &mut Command, profile: Option<&Path>) {
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().to_ascii_uppercase().starts_with("ANTHROPIC_") {
            command.env_remove(key);
        }
    }
    for key in ["CLAUDE_OAUTH_TOKEN", "CLAUDE_OAUTH_SCOPES", "CLAUDE_CODE_OAUTH_TOKEN"] {
        command.env_remove(key);
    }
    match profile {
        Some(path) => command.env("CLAUDE_CONFIG_DIR", path),
        None => command.env_remove("CLAUDE_CONFIG_DIR"),
    };
}

fn claude_command(binary: &Path, profile: Option<&Path>) -> Command {
    let mut command = hidden(Command::new(binary));
    use_account(&mut command, profile);
    command
}

/// Keeps a console program from flashing a window over the popover.
pub(crate) fn hidden(command: Command) -> Command {
    #[cfg(windows)]
    let command = {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        command
    };
    command
}

/// Runs a command to its end and returns what it printed, whatever its exit
/// code. `None` when it cannot start or runs past `timeout`; it is stopped.
pub(crate) fn output_within(mut command: Command, timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = OwnedChild::spawn(&mut command).ok()?;
    let stdout = child.take_stdout()?;
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let _ = stdout.take(256 * 1024).read_to_end(&mut output);
        let _ = sender.send(output);
    });
    let output = receiver.recv_timeout(timeout).ok();
    while child.is_running().unwrap_or(false) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let _ = child.stop_with_timeout(Duration::from_secs(1));
    output.map(|data| String::from_utf8_lossy(&data).into_owned())
}

#[cfg(windows)]
pub(crate) fn windows_powershell() -> io::Result<PathBuf> {
    let system = std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("No SystemRoot"))?;
    Ok(PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
}

/// Opens a terminal window on `claude auth login` for one account.
#[cfg(windows)]
fn open_login(profile: Option<&Path>, _scripts: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    let mut command = Command::new(windows_powershell()?);
    use_account(&mut command, profile);
    command
        .creation_flags(0x0000_0010) // CREATE_NEW_CONSOLE
        .args(["-NoProfile", "-Command",
            "$Host.UI.RawUI.WindowTitle = 'BirdNion - Claude'; & $env:BIRDNION_CLAUDE auth login; Write-Host ''; [void](Read-Host 'BirdNion: done, press Enter to close this window / xong, nhấn Enter để đóng cửa sổ này')"])
        .env(
            "BIRDNION_CLAUDE",
            claude_binary().unwrap_or_else(|| "claude".into()),
        )
        .spawn()
        .map(drop)
}

/// Terminal emulators differ in what environment they pass on, so the login
/// runs from a small script that sets its own.
#[cfg(unix)]
fn open_login(profile: Option<&Path>, scripts: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let account = match profile {
        Some(path) => format!("export CLAUDE_CONFIG_DIR={}", shell_quote(&path.to_string_lossy())),
        None => "unset CLAUDE_CONFIG_DIR".into(),
    };
    let binary = claude_binary().unwrap_or_else(|| "claude".into());
    let script = format!(
        "#!/bin/sh\n{account}\n{} auth login\nprintf '\\nBirdNion: done, press Enter to close this window / xong, nhấn Enter để đóng cửa sổ này '\nread -r _\n",
        shell_quote(&binary.to_string_lossy())
    );
    let path = profile.unwrap_or(scripts).join("birdnion-login.sh");
    atomic_file::write_private_atomic(&path, script.as_bytes())?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
    for (terminal, option) in [
        ("x-terminal-emulator", "-e"),
        ("gnome-terminal", "--"),
        ("konsole", "-e"),
        ("xfce4-terminal", "-x"),
        ("alacritty", "-e"),
        ("kitty", "--"),
        ("foot", "--"),
        ("xterm", "-e"),
    ] {
        if let Some(terminal) = executable::resolve_executable(terminal) {
            let mut command = Command::new(terminal);
            use_account(&mut command, profile);
            if command.arg(option).arg(&path).spawn().is_ok() {
                return Ok(());
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "No terminal emulator found",
    ))
}

// MARK: - Shell startup files

/// Both PowerShell editions load `profile.ps1` from the Documents folder,
/// which OneDrive may have moved, so the caller resolves that folder.
#[cfg(windows)]
fn startup_files(documents: Option<&Path>) -> Vec<StartupFile> {
    let Some(documents) = documents else {
        return Vec::new();
    };
    vec![
        StartupFile {
            path: documents.join(r"WindowsPowerShell\profile.ps1"),
            create: true,
        },
        StartupFile {
            path: documents.join(r"PowerShell\profile.ps1"),
            create: executable::resolve_executable("pwsh").is_some(),
        },
    ]
}

#[cfg(unix)]
fn startup_files(_documents: Option<&Path>) -> Vec<StartupFile> {
    let Ok(home) = home() else {
        return Vec::new();
    };
    [(".bashrc", true), (".zshrc", false), (".bash_profile", false)]
        .map(|(name, create)| StartupFile {
            path: home.join(name),
            create,
        })
        .into()
}

/// Whether the PowerShell edition behind a startup file runs scripts at all.
/// Adding a profile where it does not would print an error in every window.
#[cfg(windows)]
fn runs_scripts(file: &StartupFile) -> bool {
    let core = file
        .path
        .parent()
        .is_some_and(|directory| directory.ends_with("PowerShell"));
    let program = if core {
        executable::resolve_executable("pwsh")
    } else {
        windows_powershell().ok()
    };
    let Some(program) = program else {
        return false;
    };
    let mut command = hidden(Command::new(program));
    command
        .args(["-NoProfile", "-NonInteractive", "-Command", "Get-ExecutionPolicy"])
        .env_remove("PSExecutionPolicyPreference");
    output_within(command, STATUS_TIMEOUT).is_some_and(|policy| policy_runs_profiles(&policy))
}

#[cfg(unix)]
fn runs_scripts(_file: &StartupFile) -> bool {
    true
}

#[cfg(any(windows, test))]
fn policy_runs_profiles(policy: &str) -> bool {
    matches!(policy.trim(), "RemoteSigned" | "Unrestricted" | "Bypass")
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Text in the encoding of an existing startup file. PowerShell's own `>`
/// writes UTF-16, so appending plain bytes there would corrupt the file.
fn encode_like(existing: &[u8], text: &str) -> Vec<u8> {
    if existing.starts_with(&[0xFF, 0xFE]) {
        text.encode_utf16().flat_map(u16::to_le_bytes).collect()
    } else {
        text.as_bytes().to_vec()
    }
}

/// True for BirdNion's own block and for the command from Settings that a
/// user pasted in by hand.
fn loads_wrapper(path: &Path) -> bool {
    fs::read(path)
        .is_ok_and(|data| find(&data, &encode_like(&data, wrapper_name())).is_some())
}

/// Adds the block, or refreshes the one already there. Writes in place, never
/// an atomic replace: startup files are often links into a dotfiles folder.
fn install_block(path: &Path, block: &str) -> io::Result<()> {
    let mut data = match fs::read(path) {
        Ok(data) => data,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            Vec::new()
        }
        Err(err) => return Err(err),
    };
    let (start, end) = (encode_like(&data, RC_START), encode_like(&data, RC_END));
    if let Some(from) = find(&data, &start) {
        let Some(length) = find(&data[from..], &end) else {
            return Ok(());
        };
        let to = from + length + end.len();
        let replacement = encode_like(&data, block);
        if data[from..to] != replacement[..] {
            drop(data.splice(from..to, replacement));
            fs::write(path, &data)?;
        }
        return Ok(());
    }
    if loads_wrapper(path) {
        return Ok(());
    }
    let newline = if cfg!(windows) { "\r\n" } else { "\n" };
    let lead = if data.is_empty() { "" } else { newline };
    let addition = encode_like(&data, &format!("{lead}{block}{newline}"));
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(&addition)
}

fn enable_terminal(store: &Store, startup: &[StartupFile]) -> io::Result<()> {
    let block = store.startup_block();
    let mut targets = startup
        .iter()
        .filter(|file| file.create || file.path.is_file())
        .filter(|file| runs_scripts(file))
        .peekable();
    if targets.peek().is_none() {
        return Err(io::Error::other(if cfg!(windows) && !startup.is_empty() {
            POLICY_ERROR
        } else {
            "No shell startup file found"
        }));
    }
    store.write_wrapper()?;
    targets.try_for_each(|file| install_block(&file.path, &block))
}

// MARK: - Entry points

pub(crate) fn active_directory() -> io::Result<Option<PathBuf>> {
    let store = Store::open()?;
    let id = store.active()?;
    Ok(store.account(&id))
}

/// Name shown for a managed account: the one given in Settings, else the
/// email it signed in with.
pub(crate) fn label(profile: &Path) -> Option<String> {
    read(&profile.join("birdnion-label"), 512)
        .ok()
        .flatten()
        .filter(|label| !label.is_empty())
        .or_else(|| managed_identity(profile).email)
}

pub(crate) fn active_id() -> Option<String> {
    Store::open().ok()?.active().ok()
}

/// Remembers the lowest remaining quota of `account`, so the menu can show
/// every account without a fetch each. `email` is the login the numbers came
/// from: a browser-cookie fallback can report another account's quota.
pub(crate) fn save_quota(
    account: &str,
    remaining_pct: i32,
    last_checked: i64,
    email: Option<&str>,
) -> io::Result<()> {
    let _guard = lock()?;
    let store = Store::open()?;
    // Switched while the fetch ran: the numbers belong to the other account.
    if store.active()? != account {
        return Ok(());
    }
    let expected = match store.account(account) {
        Some(profile) => managed_identity(&profile).email,
        None => system_identity().email,
    };
    if let (Some(expected), Some(email)) = (expected, email) {
        if !expected.eq_ignore_ascii_case(email) {
            return Ok(());
        }
    }
    let mut snapshots = store.snapshots();
    snapshots.insert(
        account.into(),
        Snapshot {
            remaining_pct: remaining_pct.clamp(0, 100),
            last_checked,
        },
    );
    store.save_snapshots(&snapshots)
}

/// Signs the account out of Claude Code, then takes it off the list. With
/// `keep_history` its directory stays in the archive; without it (a new
/// account whose first login did not work out) the directory is deleted.
fn remove(id: &str, keep_history: bool) -> io::Result<()> {
    if !keep_history && !new_accounts().contains(id) {
        return Err(io::Error::other("Only a new account can be discarded"));
    }
    let profile = {
        let _guard = lock()?;
        Store::open()?.account(id).ok_or_else(unknown_account)?
    };
    if let Some(binary) = claude_binary() {
        let mut command = claude_command(&binary, Some(&profile));
        command.args(["auth", "logout"]);
        let _ = output_within(command, LOGOUT_TIMEOUT);
    }
    let _guard = lock()?;
    let archived = Store::open()?.archive(id)?;
    new_accounts().remove(id);
    if !keep_history {
        // Already off the list; leftovers in the archive are harmless.
        let _ = delete_profile(&archived);
    }
    Ok(())
}

/// `documents` is the user's Documents folder, where PowerShell keeps its
/// profiles; unused elsewhere.
pub(crate) fn action(action: &str, value: &str, documents: Option<&Path>) -> io::Result<State> {
    let startup = startup_files(documents);
    // These wait on Claude Code, so they take the lock only around file work.
    match action {
        "refresh" => refresh(value)?,
        "remove" => remove(value, true)?,
        "discard" => remove(value, false)?,
        _ => {}
    }
    let _guard = lock()?;
    let store = Store::open()?;
    let mut created_id = None;
    match action {
        "refresh" | "remove" | "discard" => {}
        "list" => {
            // Once per launch: an installed wrapper follows app updates.
            if startup.iter().any(|file| loads_wrapper(&file.path))
                && !WRAPPER_REFRESHED.swap(true, Ordering::Relaxed)
            {
                let _ = store.write_wrapper();
            }
        }
        "create" => {
            let id = store.create(value, &shared_root()?)?;
            store.switch(&id)?;
        }
        "add" => {
            let id = store.add("", &shared_root()?)?;
            new_accounts().insert(id.clone());
            created_id = Some(id);
        }
        "login" => {
            let profile = store.account(value);
            if profile.is_none() && value != SYSTEM {
                return Err(unknown_account());
            }
            open_login(profile.as_deref(), &store.0)?;
        }
        // The first login worked out: from now on the account is kept.
        "keep" => {
            new_accounts().remove(value);
        }
        "switch" => {
            store.switch(value)?;
            if let Some(profile) = store.account(value) {
                link_shared_config(&profile, &shared_root()?);
            }
        }
        "archive" => {
            store.archive(value)?;
        }
        "resume" if matches!(value, "0" | "1") => {
            atomic_file::write_private_atomic(&store.0.join("allow-resume"), value.as_bytes())?;
        }
        "wrapper" => store.write_wrapper()?,
        "terminal" => enable_terminal(&store, &startup)?,
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Unknown Claude account action",
            ))
        }
    }
    let mut state = store.state(&startup)?;
    state.created_id = created_id;
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Sandbox(PathBuf);

    impl Sandbox {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "birdnion claude {name} {} {}",
                std::process::id(),
                chrono::Utc::now().timestamp_nanos_opt().unwrap()
            ));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn profiles_share_projects_but_not_login_and_switch_persists() {
        let root = Sandbox::new("profiles");
        let store = Store(root.0.join("store"));
        let shared = root.0.join("default");
        assert_eq!(store.active().unwrap(), SYSTEM);
        assert!(!store.state(&[]).unwrap().allow_resume);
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
        assert!(managed_identity(&studio).logged_in);
        assert!(!managed_identity(&research).logged_in);
        store.switch(&first).unwrap();
        assert_eq!(Store(store.0.clone()).state(&[]).unwrap().active_id, first);
        store.switch(SYSTEM).unwrap();
        assert_eq!(store.state(&[]).unwrap().active_id, SYSTEM);
        assert_eq!(store.state(&[]).unwrap().accounts.len(), 3);
    }

    #[test]
    fn new_account_shares_settings() {
        let root = Sandbox::new("settings");
        let store = Store(root.0.join("store"));
        let shared = root.0.join("default");
        fs::create_dir_all(shared.join("agents")).unwrap();
        fs::write(shared.join("agents/review.md"), "agent").unwrap();
        fs::write(shared.join("settings.json"), "{\"a\":1}").unwrap();
        let id = store.add("", &shared).unwrap();
        let profile = store.account(&id).unwrap();
        assert_eq!(fs::read_to_string(profile.join("agents/review.md")).unwrap(), "agent");
        assert_eq!(fs::read_to_string(profile.join("settings.json")).unwrap(), "{\"a\":1}");
        // Replaced by rename, as BirdNion and Claude Code save it.
        atomic_file::write_private_atomic(&shared.join("settings.json"), b"{\"a\":2}").unwrap();
        link_shared_config(&profile, &shared);
        assert_eq!(fs::read_to_string(profile.join("settings.json")).unwrap(), "{\"a\":2}");
    }

    #[test]
    fn copied_settings_follow_the_original_until_the_account_changes_them() {
        let root = Sandbox::new("copies");
        let profile = root.0.join("profile");
        fs::create_dir_all(&profile).unwrap();
        let target = root.0.join("CLAUDE.md");
        let copy = profile.join("CLAUDE.md");
        for text in ["one", "two"] {
            fs::write(&target, text).unwrap();
            copy_shared_file(&target, &profile, "CLAUDE.md").unwrap();
            assert_eq!(fs::read_to_string(&copy).unwrap(), text);
        }
        fs::write(&copy, "own").unwrap();
        fs::write(&target, "three").unwrap();
        copy_shared_file(&target, &profile, "CLAUDE.md").unwrap();
        assert_eq!(fs::read_to_string(&copy).unwrap(), "own");
    }

    #[test]
    fn archive_keeps_files_and_falls_back_to_the_default_login() {
        let root = Sandbox::new("archive");
        let store = Store(root.0.join("store"));
        let shared = root.0.join("default");
        let id = store.add("", &shared).unwrap();
        fs::write(store.account(&id).unwrap().join("note"), "kept").unwrap();
        store.switch(&id).unwrap();
        let archived = store.archive(&id).unwrap();
        assert_eq!(store.active().unwrap(), SYSTEM);
        assert!(store.account(&id).is_none());
        assert!(archived
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(&format!("{id}-")));
        assert_eq!(fs::read_to_string(archived.join("note")).unwrap(), "kept");
        assert!(store.archive(&id).is_err());
    }

    #[test]
    fn deleting_a_profile_never_reaches_shared_history() {
        let root = Sandbox::new("delete");
        let store = Store(root.0.join("store"));
        let shared = root.0.join("default");
        fs::create_dir_all(shared.join("skills/one")).unwrap();
        fs::write(shared.join("skills/one/SKILL.md"), "skill").unwrap();
        let id = store.add("", &shared).unwrap();
        fs::write(shared.join("projects/session.jsonl"), "session").unwrap();
        fs::write(shared.join("history.jsonl"), "history").unwrap();
        let archived = store.archive(&id).unwrap();
        delete_profile(&archived).unwrap();
        assert!(!archived.exists());
        for (name, text) in [
            ("skills/one/SKILL.md", "skill"),
            ("projects/session.jsonl", "session"),
            ("history.jsonl", "history"),
        ] {
            assert_eq!(fs::read_to_string(shared.join(name)).unwrap(), text);
        }
    }

    #[test]
    fn only_a_pending_new_account_can_be_discarded() {
        assert!(remove("abcdef0123456789abcdef0123456789", false).is_err());
    }

    #[test]
    fn auth_status_names_the_account_and_signing_out_keeps_the_name() {
        let status = parse_auth_status(
            "notice\n{\"loggedIn\":true,\"email\":\"a@example.test\",\"orgName\":null,\"subscriptionType\":\"max\",\"x\":1}\n",
        )
        .unwrap();
        assert_eq!(status.email.as_deref(), Some("a@example.test"));
        let known = merged_identity(Identity::default(), status);
        assert_eq!(known.subscription_type.as_deref(), Some("max"));
        let signed_out = parse_auth_status("{\"loggedIn\":false}").unwrap();
        let after = merged_identity(known, signed_out);
        assert!(!after.logged_in);
        assert_eq!(after.email.as_deref(), Some("a@example.test"));
        assert!(parse_auth_status("command not found").is_none());
        assert!(parse_auth_status("{\"error\":1}").is_none());
    }

    #[test]
    fn custom_backend_is_named_only_when_one_is_set() {
        let name = |settings: Value| custom_backend_name(&settings);
        assert_eq!(name(json!({})), None);
        assert_eq!(name(json!({"env": {"ANTHROPIC_BASE_URL": "https://api.anthropic.com"}})), None);
        assert_eq!(
            name(json!({"env": {"ANTHROPIC_BASE_URL": "https://api.z.ai/api/anthropic"}})).as_deref(),
            Some("api.z.ai")
        );
        assert_eq!(name(json!({"apiKeyHelper": "x"})).as_deref(), Some("API key"));
        assert_eq!(
            name(json!({"env": {"ANTHROPIC_AUTH_TOKEN": "x"}})).as_deref(),
            Some("API key")
        );
    }

    #[test]
    fn startup_block_is_added_once_and_keeps_the_file_encoding() {
        let root = Sandbox::new("startup");
        let store = Store(root.0.join("store"));
        let block = store.startup_block();
        assert!(block.contains(wrapper_name()));
        let utf16 = |text: &str| -> Vec<u8> {
            [0xFF, 0xFE]
                .into_iter()
                .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
                .collect()
        };
        for (name, before) in [
            ("missing/profile.ps1", None),
            ("plain.ps1", Some(b"# mine".to_vec())),
            ("wide.ps1", Some(utf16("# mine"))),
        ] {
            let path = root.0.join(name);
            if let Some(before) = &before {
                fs::write(&path, before).unwrap();
            }
            assert!(!loads_wrapper(&path));
            install_block(&path, &format!("{RC_START}\nobsolete-line\n{RC_END}")).unwrap();
            install_block(&path, &block).unwrap();
            let once = fs::read(&path).unwrap();
            assert!(loads_wrapper(&path));
            assert!(once.starts_with(&before.unwrap_or_default()));
            assert!(find(&once, &encode_like(&once, "obsolete-line")).is_none());
            install_block(&path, &block).unwrap();
            assert_eq!(fs::read(&path).unwrap(), once);
        }
    }

    #[test]
    fn profile_scripts_need_a_policy_that_runs_them() {
        assert!(policy_runs_profiles("RemoteSigned\r\n"));
        assert!(!policy_runs_profiles("Restricted\r\n"));
        assert!(!policy_runs_profiles("AllSigned"));
        assert!(!policy_runs_profiles(""));
    }

    #[test]
    fn quota_is_shown_for_signed_in_accounts_only() {
        let root = Sandbox::new("quota");
        let store = Store(root.0.join("store"));
        let id = store.add("", &root.0.join("default")).unwrap();
        let snapshot = Snapshot {
            remaining_pct: 42,
            last_checked: 1,
        };
        store
            .save_snapshots(&HashMap::from([(id.clone(), snapshot)]))
            .unwrap();
        assert_eq!(store.state(&[]).unwrap().accounts[1].quota_remaining, None);
        fs::write(store.account(&id).unwrap().join(".credentials.json"), "{}").unwrap();
        assert_eq!(store.state(&[]).unwrap().accounts[1].quota_remaining, Some(42));
        store.archive(&id).unwrap();
        assert!(store.snapshots().is_empty());
    }
}
