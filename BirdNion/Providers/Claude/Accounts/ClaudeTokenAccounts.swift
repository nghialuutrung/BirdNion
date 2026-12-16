import Foundation
import Darwin
import AppKit
import CryptoKit

// Native multi-account store for Claude, mirroring the Claude slice of
// CodexBarCore's TokenAccounts. Stores a list of accounts (each carries a token
// — a web sessionKey or an Admin API key — plus a label and the linked
// organization) and which one is active. Persisted as JSON at
// ~/Library/Application Support/BirdNion/claude-accounts.json with 0600 perms.
// OAuth stays single-account (driven by the system Keychain), so this store
// only governs the web/admin sources + the account switcher UI.

/// One stored Claude account.
struct ClaudeTokenAccount: Codable, Identifiable, Equatable, Sendable {
    let id: UUID
    let label: String
    /// Web sessionKey (`sk-ant-…`) or Admin API key, depending on `kind`.
    let token: String
    let kind: Kind
    let addedAt: Date
    var lastUsed: Date?
    /// Account email / login the token resolves to (filled after first fetch).
    var externalIdentifier: String?
    /// Anthropic organization UUID this token belongs to.
    var organizationID: String?

    enum Kind: String, Codable, Sendable {
        case web      // claude.ai sessionKey cookie
        case admin    // Anthropic Admin API key
    }

    init(id: UUID = UUID(),
         label: String,
         token: String,
         kind: Kind,
         addedAt: Date = Date(),
         lastUsed: Date? = nil,
         externalIdentifier: String? = nil,
         organizationID: String? = nil) {
        self.id = id
        self.label = label
        self.token = token
        self.kind = kind
        self.addedAt = addedAt
        self.lastUsed = lastUsed
        self.externalIdentifier = externalIdentifier
        self.organizationID = organizationID
    }

    /// Best display name: explicit label → external identifier → kind.
    var displayName: String {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        if let ext = externalIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines), !ext.isEmpty {
            return ext
        }
        return kind == .admin ? "Admin key" : "Web session"
    }
}

/// The persisted account list + which one is active.
struct ClaudeTokenAccountData: Codable, Equatable, Sendable {
    var version: Int
    var accounts: [ClaudeTokenAccount]
    var activeIndex: Int

    init(version: Int = 1, accounts: [ClaudeTokenAccount] = [], activeIndex: Int = 0) {
        self.version = version
        self.accounts = accounts
        self.activeIndex = activeIndex
    }

    /// Active index clamped to a valid range (0 when empty).
    func clampedActiveIndex() -> Int {
        guard !accounts.isEmpty else { return 0 }
        return min(max(activeIndex, 0), accounts.count - 1)
    }

    var active: ClaudeTokenAccount? {
        guard !accounts.isEmpty else { return nil }
        return accounts[clampedActiveIndex()]
    }
}

/// File-backed CRUD for the Claude account list.
enum ClaudeTokenAccountStore {
    static let maxStoredBytes = 1 * 1024 * 1024

    enum MutationError: LocalizedError, Equatable {
        case persistenceFailed

        var errorDescription: String? {
            "Không thể lưu thay đổi tài khoản Claude."
        }
    }

    static func defaultURL() -> URL {
        let support = FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        return support.appendingPathComponent("BirdNion/claude-accounts.json")
    }

    static func load(url: URL = defaultURL()) -> ClaudeTokenAccountData {
        do {
            guard let data = try readBoundedData(url: url) else {
                return ClaudeTokenAccountData()
            }
            return try JSONDecoder().decode(ClaudeTokenAccountData.self, from: data)
        } catch {
            return ClaudeTokenAccountData()
        }
    }

    /// Mutations may initialize a genuinely missing store, but must never
    /// reinterpret an unreadable or malformed existing credential file as an
    /// empty account list. Doing so would let the next write erase accounts.
    private static func loadForMutation(
        url: URL
    ) -> Result<ClaudeTokenAccountData, MutationError> {
        do {
            guard let data = try readBoundedData(url: url) else {
                return .success(ClaudeTokenAccountData())
            }
            return .success(try JSONDecoder().decode(ClaudeTokenAccountData.self, from: data))
        } catch {
            return .failure(.persistenceFailed)
        }
    }

    /// Open the exact filesystem object without following links, reject
    /// non-regular files before reading, and cap allocation. This keeps a
    /// dangling symlink, FIFO, directory, or oversized existing credential
    /// store from being reinterpreted as a genuinely missing empty store.
    private static func readBoundedData(url: URL) throws -> Data? {
        let descriptor = url.path.withCString {
            Darwin.open($0, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        }
        if descriptor < 0 {
            if errno == ENOENT { return nil }
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }

        var info = stat()
        guard fstat(descriptor, &info) == 0,
              info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
              info.st_size >= 0,
              info.st_size <= maxStoredBytes,
              let data = try handle.read(upToCount: maxStoredBytes + 1),
              data.count <= maxStoredBytes
        else { throw MutationError.persistenceFailed }
        return data
    }

    @discardableResult
    static func save(_ data: ClaudeTokenAccountData, url: URL = defaultURL()) -> Bool {
        do {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            let blob = try encoder.encode(data)
            guard blob.count <= maxStoredBytes else { return false }
            // Reuse the app's staged O_EXCL + fchmod(0600) + fsync + atomic
            // rename writer. Permission failure is a persistence failure, not
            // a best-effort warning for a file containing credentials.
            try CodexAuthStore.writePrivateFile(blob, to: url)
            NotificationCenter.default.post(name: .birdnionClaudeAccountChanged, object: nil)
            return true
        } catch {
            return false
        }
    }

    // MARK: - Mutations

    @discardableResult
    static func add(
        _ account: ClaudeTokenAccount,
        url: URL = defaultURL()
    ) -> Result<ClaudeTokenAccountData, MutationError> {
        guard case .success(var data) = loadForMutation(url: url) else {
            return .failure(.persistenceFailed)
        }
        data.accounts.append(account)
        data.activeIndex = data.accounts.count - 1   // newly added becomes active
        guard save(data, url: url) else { return .failure(.persistenceFailed) }
        return .success(data)
    }

    @discardableResult
    static func remove(
        id: UUID,
        url: URL = defaultURL()
    ) -> Result<ClaudeTokenAccountData, MutationError> {
        guard case .success(var data) = loadForMutation(url: url) else {
            return .failure(.persistenceFailed)
        }
        guard let idx = data.accounts.firstIndex(where: { $0.id == id }) else {
            return .success(data)
        }
        data.accounts.remove(at: idx)
        if data.activeIndex >= data.accounts.count { data.activeIndex = max(0, data.accounts.count - 1) }
        guard save(data, url: url) else { return .failure(.persistenceFailed) }
        return .success(data)
    }

    @discardableResult
    static func setActive(
        id: UUID,
        url: URL = defaultURL()
    ) -> Result<ClaudeTokenAccountData, MutationError> {
        guard case .success(var data) = loadForMutation(url: url) else {
            return .failure(.persistenceFailed)
        }
        guard let idx = data.accounts.firstIndex(where: { $0.id == id }) else {
            return .success(data)
        }
        data.activeIndex = idx
        data.accounts[idx].lastUsed = Date()
        guard save(data, url: url) else { return .failure(.persistenceFailed) }
        return .success(data)
    }

    static func active(url: URL = defaultURL()) -> ClaudeTokenAccount? {
        load(url: url).active
    }
}

// MARK: - Claude Code CLI accounts (CLAUDE_CONFIG_DIR per account)

/// One Claude Code login the app knows about. `system` is the default
/// `~/.claude` login; every managed account owns its own `CLAUDE_CONFIG_DIR`,
/// so Claude Code itself logs in, stores and refreshes that account's token
/// (in a Keychain item suffixed with a hash of the dir). BirdNion never copies
/// or stores the token — switching only changes which dir is active.
struct ClaudeCLIAccount: Codable, Identifiable, Equatable, Sendable {
    let id: String              // "system" or a UUID string
    var email: String?
    var orgName: String?
    var subscriptionType: String?
    var loggedIn: Bool

    var isSystem: Bool { id == ClaudeCLIAccountStore.systemID }
}

enum ClaudeCLIAccountStore {
    static let systemID = "system"
    static let activeKey = "claudeCLIActiveAccountID"

    /// Managed account dirs live next to BirdNion's config (no spaces in the
    /// path, so the dir also works pasted into a shell).
    static func baseURL() -> URL {
        URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".config/birdnion", isDirectory: true)
    }

    static func accountsDirURL() -> URL {
        baseURL().appendingPathComponent("claude-accounts", isDirectory: true)
    }

    static func configDir(for id: String) -> String? {
        guard id != systemID else { return nil }
        return accountsDirURL().appendingPathComponent(id, isDirectory: true).path
    }

    private static func listURL() -> URL {
        baseURL().appendingPathComponent("claude-cli-accounts.json")
    }

    /// Read by the `claude` shell wrapper on every launch: holds the active
    /// managed dir, or is empty for the default `~/.claude` login.
    static func activeDirFileURL() -> URL {
        baseURL().appendingPathComponent("claude-active-dir")
    }

    // MARK: Active account

    static func activeID() -> String {
        // Unit tests run inside the app's defaults domain; keep them on the
        // default login whatever account the developer has selected.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { return systemID }
        let id = UserDefaults.standard.string(forKey: activeKey) ?? systemID
        guard id == systemID || FileManager.default.fileExists(atPath: configDir(for: id) ?? "") else {
            return systemID
        }
        return id
    }

    /// The `CLAUDE_CONFIG_DIR` of the active managed account, nil for system.
    static func activeConfigDir() -> String? {
        configDir(for: activeID())
    }

    /// Keychain service Claude Code uses for a config dir: the plain name for
    /// the default dir, else suffixed with the first 8 hex chars of
    /// sha256(NFC path) — Claude Code 2.1.x's own rule.
    static func keychainService(forConfigDir dir: String?) -> String {
        let base = "Claude Code-credentials"
        guard let dir, !dir.isEmpty else { return base }
        let digest = SHA256.hash(data: Data(dir.precomposedStringWithCanonicalMapping.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "\(base)-\(hex.prefix(8))"
    }

    static func setActive(_ id: String) throws {
        let line = configDir(for: id) ?? ""
        try FileManager.default.createDirectory(at: baseURL(), withIntermediateDirectories: true)
        try Data((line.isEmpty ? "" : line + "\n").utf8).write(to: activeDirFileURL(), options: .atomic)
        UserDefaults.standard.set(id, forKey: activeKey)
        NotificationCenter.default.post(name: .birdnionClaudeAccountChanged, object: nil)
    }

    // MARK: Account list

    static func allAccounts() -> [ClaudeCLIAccount] {
        var managed: [ClaudeCLIAccount] = []
        if let data = try? Data(contentsOf: listURL()),
           let decoded = try? JSONDecoder().decode([ClaudeCLIAccount].self, from: data) {
            managed = decoded.filter { !$0.isSystem }
        }
        let configIdentity = cachedSystemAccount == nil ? systemConfigIdentity() : nil
        let system = cachedSystemAccount ?? ClaudeCLIAccount(
            id: systemID, email: configIdentity?.email, orgName: configIdentity?.orgName,
            subscriptionType: nil, loggedIn: true)
        return [system] + managed
    }

    /// The account the default `~/.claude` login last belonged to, read from
    /// `~/.claude.json`. Claude Code keeps this record after its token is
    /// cleared, so a signed-out system account can still be named.
    static func systemConfigIdentity(
        home: URL = URL(fileURLWithPath: NSHomeDirectory())
    ) -> (email: String, orgName: String?)? {
        guard let data = try? Data(contentsOf: home.appendingPathComponent(".claude.json")),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let account = json["oauthAccount"] as? [String: Any],
              let email = (account["emailAddress"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines),
              !email.isEmpty
        else { return nil }
        return (email, account["organizationName"] as? String)
    }

    private static var cachedSystemAccount: ClaudeCLIAccount?

    private static func saveManaged(_ accounts: [ClaudeCLIAccount]) throws {
        try FileManager.default.createDirectory(at: baseURL(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        try encoder.encode(accounts.filter { !$0.isSystem }).write(to: listURL(), options: .atomic)
    }

    /// Creates an empty config dir for a new account and returns its id. The
    /// login itself happens in Terminal through Anthropic's own flow.
    static func createManagedAccount() throws -> String {
        let id = UUID().uuidString.lowercased()
        guard let dir = configDir(for: id) else { throw CocoaError(.fileWriteUnknown) }
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        linkSharedConfig(into: dir)
        var managed = allAccounts().filter { !$0.isSystem }
        managed.append(ClaudeCLIAccount(id: id, email: nil, orgName: nil, subscriptionType: nil, loggedIn: false))
        try saveManaged(managed)
        return id
    }

    /// Logs the account out in Claude Code (revokes its token and drops its
    /// Keychain item), then takes its config dir away. With `preserveHistory`
    /// the dir is moved into the archive, so its sessions stay readable;
    /// without it (an account that never finished its first login) the dir
    /// is deleted. Falls back to the system login when the removed account
    /// was active. A failed move or delete throws and keeps the account
    /// listed, so nothing is left behind as an unlisted dir.
    static func removeManagedAccount(_ id: String, preserveHistory: Bool = true) async throws {
        guard id != systemID, let dir = configDir(for: id) else { return }
        if let binary = ClaudeCLIResolver.resolvedBinaryPath() {
            _ = try? await ClaudeCLISession.runDirectProcess(
                binary: binary, arguments: ["auth", "logout"], timeout: 15,
                environment: ClaudeCLISession.launchEnvironment(configDir: dir))
        }
        // Read the stored selection, not `activeID()`: that one already falls
        // back to the system login once the dir is gone. Switch away before
        // the dir moves, so the shell wrapper never launches into a dir that
        // no longer exists; switch back if the move fails.
        let wasActive = UserDefaults.standard.string(forKey: activeKey) == id
        if wasActive { try setActive(systemID) }
        do {
            if FileManager.default.fileExists(atPath: dir) {
                if preserveHistory {
                    try archiveConfigDir(URL(fileURLWithPath: dir, isDirectory: true), id: id)
                } else {
                    try FileManager.default.removeItem(atPath: dir)
                }
            }
        } catch {
            if wasActive { try? setActive(id) }
            throw error
        }
        try saveManaged(allAccounts().filter { !$0.isSystem && $0.id != id })
    }

    /// Removed accounts' config dirs, kept for their session history.
    static func archiveDirURL() -> URL {
        baseURL().appendingPathComponent("claude-accounts-archive", isDirectory: true)
    }

    /// Moves `dir` to `<archiveRoot>/<id>-<UTC timestamp>` and returns the
    /// new location. A rename on the same volume, so it is all-or-nothing.
    @discardableResult
    static func archiveConfigDir(_ dir: URL, id: String, now: Date = Date(),
                                 archiveRoot: URL = archiveDirURL()) throws -> URL {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        try FileManager.default.createDirectory(at: archiveRoot, withIntermediateDirectories: true)
        let destination = archiveRoot.appendingPathComponent(
            "\(id)-\(formatter.string(from: now))", isDirectory: true)
        try FileManager.default.moveItem(at: dir, to: destination)
        return destination
    }

    /// What to do with an account once its Terminal login stops waiting.
    enum LoginOutcome: Equatable {
        case keep
        /// The new account never logged in: drop its empty dir.
        case discardEmpty
        /// The new account logged in as one already listed.
        case discardDuplicate
    }

    /// Only an account created for this login may be discarded. Logging an
    /// existing account in again never removes it, whether the login was
    /// cancelled, timed out, or landed on another listed account, because
    /// its dir holds that account's session history.
    static func loginOutcome(isNewAccount: Bool, loggedIn: Bool, isDuplicate: Bool) -> LoginOutcome {
        guard isNewAccount else { return .keep }
        if !loggedIn { return .discardEmpty }
        return isDuplicate ? .discardDuplicate : .keep
    }

    /// Settings, hooks, plugins, skills… stay shared with `~/.claude` through
    /// symlinks (only the login and `.claude.json` are per account), so
    /// switching accounts never looks like a fresh Claude Code install.
    /// Idempotent: existing entries in the account dir are left alone.
    static let sharedConfigItems = [
        "settings.json", "CLAUDE.md", "agents", "commands", "skills", "plugins",
        "hooks", "output-styles", "keybindings.json", "statusline.sh",
    ]

    /// Session history every account reads and writes in `~/.claude`, so a
    /// switch never hides a session and removing an account never takes its
    /// history along. Claude Code itself still asks before one account
    /// continues a session that another account started.
    static let sharedHistoryItems = ["projects", "file-history", "history.jsonl"]

    static func linkSharedConfig(
        into dir: String,
        sharedRoot: URL = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".claude")
    ) {
        let fm = FileManager.default
        let source = sharedRoot
        linkSharedHistory(into: URL(fileURLWithPath: dir, isDirectory: true), sharedRoot: sharedRoot)
        for item in sharedConfigItems {
            let target = source.appendingPathComponent(item)
            let link = URL(fileURLWithPath: dir).appendingPathComponent(item)
            guard fm.fileExists(atPath: target.path),
                  (try? fm.destinationOfSymbolicLink(atPath: link.path)) == nil,
                  !fm.fileExists(atPath: link.path)
            else { continue }
            try? fm.createSymbolicLink(at: link, withDestinationURL: target)
        }
    }

    /// Name of a non-Anthropic backend configured in `~/.claude/settings.json`
    /// (proxy host, or "API key"), nil for the official subscription login.
    /// While one is set, switching the Claude login has no effect.
    static func customBackendName() -> String? {
        let url = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".claude/settings.json")
        guard let data = try? Data(contentsOf: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return nil }
        let env = json["env"] as? [String: Any] ?? [:]
        if let base = env["ANTHROPIC_BASE_URL"] as? String,
           let host = URL(string: base)?.host, !host.isEmpty,
           !host.hasSuffix("anthropic.com") {
            return host
        }
        if json["apiKeyHelper"] != nil || env["ANTHROPIC_API_KEY"] != nil || env["ANTHROPIC_AUTH_TOKEN"] != nil {
            return "API key"
        }
        return nil
    }

    /// Asked once, on the first switch while the shell wrapper is missing.
    static let terminalPromptDismissedKey = "claudeCLITerminalPromptDismissed"

    // MARK: Identity (claude auth status)

    private struct AuthStatus: Decodable {
        let loggedIn: Bool
        let email: String?
        let orgName: String?
        let subscriptionType: String?
    }

    /// Re-reads every account's login identity via `claude auth status --json`
    /// run against its own config dir, and persists what changed.
    @discardableResult
    static func refreshIdentities() async -> [ClaudeCLIAccount] {
        guard let binary = ClaudeCLIResolver.resolvedBinaryPath() else { return allAccounts() }
        var updated: [ClaudeCLIAccount] = []
        for var account in allAccounts() {
            if let dir = configDir(for: account.id) { linkSharedConfig(into: dir) }
            if let status = await authStatus(binary: binary, configDir: configDir(for: account.id)) {
                account.loggedIn = status.loggedIn
                if status.loggedIn {
                    account.email = status.email ?? account.email
                    account.orgName = status.orgName ?? account.orgName
                    account.subscriptionType = status.subscriptionType ?? account.subscriptionType
                } else if account.isSystem, account.email == nil,
                          let identity = systemConfigIdentity() {
                    account.email = identity.email
                    account.orgName = identity.orgName ?? account.orgName
                }
            }
            updated.append(account)
        }
        if let system = updated.first(where: \.isSystem) { cachedSystemAccount = system }
        // The status checks above can take seconds per account; an account
        // removed or added meanwhile must not be undone by this older list.
        let merged = mergeIdentities(updated, into: allAccounts())
        try? saveManaged(merged)
        return merged
    }

    /// The accounts of `current`, each taking the identity `refreshed` holds
    /// for the same id.
    static func mergeIdentities(_ refreshed: [ClaudeCLIAccount],
                                into current: [ClaudeCLIAccount]) -> [ClaudeCLIAccount] {
        current.map { account in refreshed.first { $0.id == account.id } ?? account }
    }

    private static func authStatus(binary: String, configDir: String?) async -> AuthStatus? {
        var env = ClaudeCLISession.launchEnvironment(configDir: configDir)
        if configDir == nil { env.removeValue(forKey: "CLAUDE_CONFIG_DIR") }
        guard let output = try? await ClaudeCLISession.runDirectProcess(
            binary: binary, arguments: ["auth", "status", "--json"], timeout: 10, environment: env),
            let start = output.firstIndex(of: "{"),
            let data = String(output[start...]).data(using: .utf8)
        else { return nil }
        return try? JSONDecoder().decode(AuthStatus.self, from: data)
    }

    // MARK: Terminal login + shell wrapper

    /// Opens Terminal on a throwaway `.command` script that runs
    /// `claude auth login` against the account's config dir. A `.command`
    /// file opens in Terminal without needing Automation permission.
    /// The system account logs in against the default `~/.claude` login, so
    /// its script clears `CLAUDE_CONFIG_DIR` instead of setting it.
    static func openLoginInTerminal(id: String) throws {
        let dir = configDir(for: id)
        let binary = ClaudeCLIResolver.resolvedBinaryPath() ?? "claude"
        let configLine = dir.map { "export CLAUDE_CONFIG_DIR=\(shellQuoted($0))" }
            ?? "unset CLAUDE_CONFIG_DIR"
        let script = """
        #!/bin/zsh
        \(configLine)
        \(shellQuoted(binary)) auth login
        echo
        echo "BirdNion: login xong — quay lại BirdNion, có thể đóng cửa sổ này."
        """
        let scriptDir = dir.map { URL(fileURLWithPath: $0, isDirectory: true) } ?? baseURL()
        try FileManager.default.createDirectory(at: scriptDir, withIntermediateDirectories: true)
        let url = scriptDir.appendingPathComponent("birdnion-login.command")
        try Data(script.utf8).write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        NSWorkspace.shared.open(url)
    }

    static let shellRCMarker = "# >>> BirdNion Claude account >>>"
    static let shellRCEndMarker = "# <<< BirdNion Claude account <<<"

    /// Present while the user lets a non-interactive resume (`claude -p` with
    /// `--resume`/`--continue`) carry on a session another account started.
    /// The shell wrapper reads it on every launch.
    static func allowAccountSwitchFileURL() -> URL {
        baseURL().appendingPathComponent("claude-allow-account-switch")
    }

    static func isAccountSwitchAllowed() -> Bool {
        FileManager.default.fileExists(atPath: allowAccountSwitchFileURL().path)
    }

    static func setAccountSwitchAllowed(_ allowed: Bool) throws {
        let url = allowAccountSwitchFileURL()
        if allowed {
            try FileManager.default.createDirectory(at: baseURL(), withIntermediateDirectories: true)
            try Data().write(to: url, options: .atomic)
        } else if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    /// zsh/bash function that points every new `claude` launch at the account
    /// selected in BirdNion. It only sets the variable for that one command,
    /// so the shell's own environment is never changed. With the system
    /// account selected it clears `CLAUDE_CONFIG_DIR`, so a value the terminal
    /// host exports (Orca sets its own Claude profile per pane) cannot win
    /// over BirdNion's choice. When the user allows it, a `--print` run that
    /// resumes or continues a session gets `--allow-account-switch`, the only
    /// mode where Claude Code accepts that flag.
    static var shellSnippet: String {
        """
        \(shellRCMarker)
        claude() {
          local d s="" p="" r="" a; d="$(cat "$HOME/.config/birdnion/claude-active-dir" 2>/dev/null)"
          if [ -e "$HOME/.config/birdnion/claude-allow-account-switch" ]; then
            for a in "$@"; do
              case "$a" in
                -p|--print) p=1 ;;
                -r|-c|--resume|--resume=*|--continue) r=1 ;;
              esac
            done
            if [ -n "$p" ] && [ -n "$r" ]; then s=--allow-account-switch; fi
          fi
          if [ -n "$d" ]; then CLAUDE_CONFIG_DIR="$d" command claude ${s:+"$s"} "$@"; else env -u CLAUDE_CONFIG_DIR claude ${s:+"$s"} "$@"; fi
        }
        \(shellRCEndMarker)
        """
    }

    /// fish has its own function syntax; same behaviour as `shellSnippet`.
    static var fishSnippet: String {
        """
        \(shellRCMarker)
        function claude --description 'Claude Code on the account selected in BirdNion'
            set -l d (cat "$HOME/.config/birdnion/claude-active-dir" 2>/dev/null)
            set -l s
            if test -e "$HOME/.config/birdnion/claude-allow-account-switch"
                set -l p
                set -l r
                for a in $argv
                    if contains -- $a -p --print
                        set p 1
                    else if contains -- $a -r -c --resume --continue; or string match -q -- '--resume=*' $a
                        set r 1
                    end
                end
                if test -n "$p"; and test -n "$r"
                    set s --allow-account-switch
                end
            end
            if test -n "$d"
                env CLAUDE_CONFIG_DIR="$d" claude $s $argv
            else
                env -u CLAUDE_CONFIG_DIR claude $s $argv
            end
        end
        \(shellRCEndMarker)
        """
    }

    /// One shell startup file that can carry the wrapper.
    struct ShellRCTarget: Equatable {
        let url: URL
        let snippet: String
        /// Created when missing; otherwise only an existing file is touched,
        /// so BirdNion never makes a shell's config appear on its own.
        let createIfMissing: Bool
    }

    static func zshrcURL() -> URL {
        URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".zshrc")
    }

    /// zsh (the macOS default) always; bash through whichever of its startup
    /// files exist (login shells read .bash_profile, others .bashrc); fish
    /// through its own conf.d file when fish is set up.
    static func shellRCTargets(home: URL = URL(fileURLWithPath: NSHomeDirectory()),
                               fileManager: FileManager = .default) -> [ShellRCTarget] {
        var targets = [ShellRCTarget(url: home.appendingPathComponent(".zshrc"),
                                     snippet: shellSnippet, createIfMissing: true)]
        for name in [".bashrc", ".bash_profile"] {
            targets.append(ShellRCTarget(url: home.appendingPathComponent(name),
                                         snippet: shellSnippet, createIfMissing: false))
        }
        let fishDir = home.appendingPathComponent(".config/fish", isDirectory: true)
        if fileManager.fileExists(atPath: fishDir.path) {
            targets.append(ShellRCTarget(
                url: fishDir.appendingPathComponent("conf.d/birdnion-claude.fish"),
                snippet: fishSnippet, createIfMissing: true))
        }
        return targets
    }

    static func isShellWrapperInstalled(url: URL = zshrcURL()) -> Bool {
        guard let text = try? String(contentsOf: url, encoding: .utf8) else { return false }
        return text.contains(shellRCMarker)
    }

    /// Replaces an installed wrapper block that differs from `snippet`.
    /// Returns true when the file was rewritten. Writes in place (never an
    /// atomic replace) so a symlinked rc file stays a symlink.
    @discardableResult
    static func upgradeShellWrapperIfNeeded(url: URL = zshrcURL(),
                                            snippet: String = shellSnippet) throws -> Bool {
        guard let text = try? String(contentsOf: url, encoding: .utf8),
              let start = text.range(of: shellRCMarker),
              let end = text.range(of: shellRCEndMarker, range: start.upperBound..<text.endIndex)
        else { return false }
        guard text[start.lowerBound..<end.upperBound] != snippet else { return false }
        let updated = text.replacingCharacters(in: start.lowerBound..<end.upperBound, with: snippet)
        try Data(updated.utf8).write(to: url)
        return true
    }

    private static var didCheckShellWrapper = false

    /// Once per launch, when the user has opted in (zsh wrapper present):
    /// refresh outdated blocks and add the wrapper to every other shell set
    /// up on this Mac, so `claude` follows BirdNion in bash and fish too.
    /// Failures wait for the next launch; the old wrapper keeps working.
    static func upgradeShellWrapperOnce() {
        guard !didCheckShellWrapper else { return }
        didCheckShellWrapper = true
        guard isShellWrapperInstalled() else { return }
        try? installShellWrapper()
    }

    /// Adds the wrapper to every shell target that lacks it and refreshes the
    /// ones holding an older block.
    static func installShellWrapper(targets: [ShellRCTarget] = shellRCTargets()) throws {
        for target in targets {
            if isShellWrapperInstalled(url: target.url) {
                try upgradeShellWrapperIfNeeded(url: target.url, snippet: target.snippet)
                continue
            }
            let exists = FileManager.default.fileExists(atPath: target.url.path)
            guard exists || target.createIfMissing else { continue }
            try appendWrapper(target.snippet, to: target.url)
        }
    }

    /// Append in place (never an atomic replace): rc files are often symlinks
    /// into a dotfiles repo and must stay ones.
    private static func appendWrapper(_ snippet: String, to url: URL) throws {
        if !FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        try handle.seekToEnd()
        try handle.write(contentsOf: Data(("\n" + snippet + "\n").utf8))
    }

    private static func shellQuoted(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

// MARK: - Shared session history

extension ClaudeCLIAccountStore {
    /// Points each `sharedHistoryItems` entry of the account dir at
    /// `sharedRoot`. History the account already holds is merged into
    /// `sharedRoot` first and only then replaced by the link, so nothing is
    /// dropped. An item that cannot be merged completely stays as it is and
    /// is retried on the next refresh. Runs one at a time: refreshes can
    /// overlap, and two merges of the same item would copy its lines twice.
    static func linkSharedHistory(into dir: URL, sharedRoot: URL) {
        historyLinkLock.lock()
        defer { historyLinkLock.unlock() }
        let fm = FileManager.default
        let tag = String(dir.lastPathComponent.prefix(8))
        for item in sharedHistoryItems {
            let link = dir.appendingPathComponent(item)
            let target = sharedRoot.appendingPathComponent(item)
            if (try? fm.destinationOfSymbolicLink(atPath: link.path)) != nil { continue }
            // Merging a tree into itself, or into a place inside it, would
            // treat every file as its own duplicate and delete it.
            guard !pathsOverlap(link, target) else { continue }
            let isFile = item.hasSuffix(".jsonl")
            do {
                try ensureSharedHistoryItem(at: target, isFile: isFile)
                if itemExists(link) || (isFile && itemExists(stagingURL(for: link))) {
                    let merged = isFile
                        ? try appendJSONLines(of: link, to: target)
                        : try mergeHistoryDirectory(link, into: target, tag: tag)
                    guard merged else { continue }
                }
                try fm.createSymbolicLink(at: link, withDestinationURL: target)
            } catch {
                continue
            }
        }
    }

    private static func ensureSharedHistoryItem(at url: URL, isFile: Bool) throws {
        let fm = FileManager.default
        guard !itemExists(url) else { return }
        if isFile {
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard fm.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
            else { throw CocoaError(.fileWriteUnknown) }
        } else {
            try fm.createDirectory(at: url, withIntermediateDirectories: true,
                                   attributes: [.posixPermissions: 0o700])
        }
    }

    /// Moves every entry of `source` into `destination`. Sub-dirs merge
    /// recursively; identical files are dropped; a JSONL file present on both
    /// sides is appended, because a running session may have written its
    /// newest lines to the old path while the merge ran; any other clash is
    /// kept beside the original under a `.birdnion-<tag>` name. Returns true
    /// once `source` is empty and removed.
    static func mergeHistoryDirectory(_ source: URL, into destination: URL, tag: String) throws -> Bool {
        let fm = FileManager.default
        try fm.createDirectory(at: destination, withIntermediateDirectories: true)
        for name in try fm.contentsOfDirectory(atPath: source.path) {
            let from = source.appendingPathComponent(name)
            let to = destination.appendingPathComponent(name)
            if name == ".DS_Store" {
                try fm.removeItem(at: from)
            } else if name.hasPrefix("."), name.hasSuffix(stagingSuffix) {
                // Left by an interrupted append: finish it into its original name.
                let original = String(name.dropFirst().dropLast(stagingSuffix.count))
                try appendFileContents(of: from, to: destination.appendingPathComponent(original))
            } else if isRealDirectory(from), isRealDirectory(to) {
                _ = try mergeHistoryDirectory(from, into: to, tag: tag)
            } else if !itemExists(to) {
                try fm.moveItem(at: from, to: to)
            } else if isRealDirectory(from) || isRealDirectory(to) {
                try moveAside(from, in: destination, tag: tag)
            } else if fm.contentsEqual(atPath: from.path, andPath: to.path) {
                try fm.removeItem(at: from)
            } else if name.hasSuffix(".jsonl") {
                _ = try appendJSONLines(of: from, to: to)
            } else {
                try moveAside(from, in: destination, tag: tag)
            }
        }
        // rmdir, not a recursive delete: it fails while a session has just
        // written a new file here, and the next refresh merges that file.
        return Darwin.rmdir(source.path) == 0
    }

    private static let historyLinkLock = NSLock()
    private static let stagingSuffix = ".birdnion-merging"

    private static func stagingURL(for file: URL) -> URL {
        file.deletingLastPathComponent().appendingPathComponent(".\(file.lastPathComponent)\(stagingSuffix)")
    }

    /// Appends the lines of `source` to `destination` and removes `source`.
    /// `source` is renamed first, so a session that writes to it by path
    /// starts a new file the next refresh picks up, instead of adding lines
    /// that the removal would drop. A staged file left by an interrupted run
    /// is finished first.
    @discardableResult
    private static func appendJSONLines(of source: URL, to destination: URL) throws -> Bool {
        let staged = stagingURL(for: source)
        if itemExists(staged) { try appendFileContents(of: staged, to: destination) }
        if itemExists(source) {
            try FileManager.default.moveItem(at: source, to: staged)
            try appendFileContents(of: staged, to: destination)
        }
        return true
    }

    /// One `O_APPEND` write of the whole file, so lines a running session
    /// appends to `destination` at the same time are never overwritten.
    private static func appendFileContents(of file: URL, to destination: URL) throws {
        var data = try Data(contentsOf: file)
        if !data.isEmpty {
            let newline = UInt8(ascii: "\n")
            if data.last != newline { data.append(newline) }
            let fd = Darwin.open(destination.path, O_RDWR | O_APPEND | O_CREAT, 0o600)
            guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            defer { Darwin.close(fd) }
            var last: UInt8 = newline
            let size = lseek(fd, 0, SEEK_END)
            if size > 0, pread(fd, &last, 1, size - 1) == 1, last != newline {
                data.insert(newline, at: 0)
            }
            try data.withUnsafeBytes { raw in
                var offset = 0
                while offset < raw.count {
                    let written = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
                    if written < 0 {
                        if errno == EINTR { continue }
                        throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
                    }
                    offset += written
                }
            }
        }
        try FileManager.default.removeItem(at: file)
    }

    /// True when `a` and `b` are the same place, or one lies inside the other,
    /// once symlinks are resolved.
    static func pathsOverlap(_ a: URL, _ b: URL) -> Bool {
        let first = resolvedPath(a), second = resolvedPath(b)
        return first == second || first.hasPrefix(second + "/") || second.hasPrefix(first + "/")
    }

    /// Real path of `url`, resolving symlinks through its nearest existing
    /// ancestor, since the item itself may not exist yet.
    private static func resolvedPath(_ url: URL) -> String {
        var existing = url.standardizedFileURL
        var tail: [String] = []
        while !itemExists(existing), existing.path != "/" {
            tail.insert(existing.lastPathComponent, at: 0)
            existing.deleteLastPathComponent()
        }
        let real = realpath(existing.path, nil).map { pointer -> String in
            defer { free(pointer) }
            return String(cString: pointer)
        } ?? existing.path
        return tail.reduce(real) { ($0 as NSString).appendingPathComponent($1) }
    }

    /// Moves a clashing entry next to the original as `<stem>.birdnion-<tag>[.ext]`.
    /// Leaves it in place when that name is taken too, so the merge retries.
    private static func moveAside(_ item: URL, in destination: URL, tag: String) throws {
        let name = item.lastPathComponent
        let ext = item.pathExtension
        let stem = ext.isEmpty ? name : String(name.dropLast(ext.count + 1))
        let renamed = destination.appendingPathComponent(
            ext.isEmpty ? "\(stem).birdnion-\(tag)" : "\(stem).birdnion-\(tag).\(ext)")
        guard !itemExists(renamed) else { return }
        try FileManager.default.moveItem(at: item, to: renamed)
    }

    /// True for anything at `url`, a dangling symlink included.
    private static func itemExists(_ url: URL) -> Bool {
        (try? FileManager.default.attributesOfItem(atPath: url.path)) != nil
    }

    private static func isRealDirectory(_ url: URL) -> Bool {
        (try? FileManager.default.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType) == .typeDirectory
    }
}
