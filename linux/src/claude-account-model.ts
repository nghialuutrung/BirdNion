// State behind the Claude account strip and menu — port of macOS
// `ClaudeAccountMenuModel` (QuotaPanel.swift). No Tauri or DOM imports, so the
// sign-in flow can be tested with fakes.

import { t } from "./i18n";

export type ClaudeAccount = {
  /** "system" for the default `~/.claude` login, else a managed id. */
  id: string;
  /** Name given in Settings; empty for accounts added from the menu. */
  label: string;
  loggedIn: boolean;
  email: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  quotaRemaining: number | null;
};

export type ClaudeAccountState = {
  accounts: ClaudeAccount[];
  activeId: string;
  allowResume: boolean;
  wrapperCommand: string | null;
  wrapperInstalled: boolean;
  backendName: string | null;
  createdId: string | null;
};

export type ClaudeAccountEntry = {
  id: string;
  title: string;
  subtitle: string;
  isDefault: boolean;
  isActive: boolean;
  needsLogin: boolean;
  canRemove: boolean;
  quotaRemaining: number | null;
};

const SYSTEM_ID = "system";
const PROMPT_DISMISSED_KEY = "birdnion.claudeTerminalPromptDismissed";
const LOGIN_POLLS = 100;
const LOGIN_POLL_MS = 3000;

/** Email, else the name given in Settings, else nothing. */
function knownName(account: ClaudeAccount): string {
  return account.email?.trim() || (account.id === SYSTEM_ID ? "" : account.label.trim());
}

export function claudeAccountName(account: ClaudeAccount): string {
  return knownName(account)
    || t(account.id === SYSTEM_ID ? "provider.systemAccount" : "provider.accountGeneric");
}

/** Strip value: the account's name, or "Account N" when personal info is
 * hidden or nothing is known about the login yet. */
export function claudeStripValue(state: ClaudeAccountState | null, hidePersonal: boolean): string {
  const index = Math.max(0, state?.accounts.findIndex((a) => a.id === state.activeId) ?? 0);
  const account = state?.accounts[index];
  const name = account && !hidePersonal ? knownName(account) : "";
  return name || `${t("provider.accountGeneric")} ${index + 1}`;
}

type Message = { kind: "duplicate" } | { kind: "policy" } | { kind: "failure"; text: string };

export type ClaudeAccountModelDeps = {
  action(name: string, value?: string): Promise<ClaudeAccountState>;
  /** The login BirdNion reads quota from changed. */
  changed(): Promise<void>;
  wait(ms: number): Promise<void>;
  storage: Pick<Storage, "getItem" | "setItem">;
  repaint(): void;
};

export function createClaudeAccountModel(deps: ClaudeAccountModelDeps) {
  let state: ClaudeAccountState | null = null;
  let waitingId: string | null = null;
  /** Tells a cancelled wait from a newer one for the same account. */
  let loginRun = 0;
  let terminalPrompt = false;
  let pendingRemovalId: string | null = null;
  let message: Message | null = null;
  let busy = false;
  /** Accounts made by `addAccount` whose first login is still pending. Only
   * these may be discarded when that login does not work out. */
  const newAccounts = new Set<string>();

  const fail = (error: unknown) => {
    const text = String(error);
    message = text.includes("execution-policy") ? { kind: "policy" } : { kind: "failure", text };
  };

  const apply = (next: ClaudeAccountState) => {
    const before = state?.activeId;
    state = next;
    if (before !== undefined && before !== next.activeId) void deps.changed().catch(() => {});
  };

  const account = (id: string) => state?.accounts.find((a) => a.id === id);

  const isDuplicate = (id: string) => {
    const email = account(id)?.email?.toLowerCase();
    return !!email && !!state?.accounts.some((a) => a.id !== id && a.email?.toLowerCase() === email);
  };

  /** Deletes an account created for a login that did not work out. It never
   * ran a session, so there is no history to archive. */
  const discard = async (id: string) => {
    try {
      apply(await deps.action("discard", id));
    } catch (error) {
      fail(error);
    }
    deps.repaint();
  };

  const startLogin = async (id: string): Promise<void> => {
    message = null;
    try {
      apply(await deps.action("login", id));
    } catch (error) {
      fail(error);
      deps.repaint();
      return;
    }
    waitingId = id;
    const run = ++loginRun;
    deps.repaint();
    let loggedIn = false;
    for (let poll = 0; poll < LOGIN_POLLS && !loggedIn; poll += 1) {
      await deps.wait(LOGIN_POLL_MS);
      if (run !== loginRun) return;
      const next = await deps.action("refresh", id).catch(() => null);
      if (run !== loginRun) return;
      if (next) apply(next);
      loggedIn = account(id)?.loggedIn === true;
    }
    waitingId = null;
    loginRun += 1;
    const duplicate = loggedIn && id !== SYSTEM_ID && isDuplicate(id);
    // Signing an existing account in again never removes it: its directory
    // holds that account's own files.
    if (newAccounts.delete(id)) {
      if (!loggedIn || duplicate) await discard(id);
      else await deps.action("keep", id).then(apply, () => {});
    }
    if (duplicate) message = { kind: "duplicate" };
    if (loggedIn && id === state?.activeId) void deps.changed().catch(() => {});
    deps.repaint();
  };

  return {
    get state() { return state; },
    get waiting() { return waitingId !== null; },
    get terminalPrompt() { return terminalPrompt; },
    get pendingRemovalId() { return pendingRemovalId; },
    get busy() { return busy; },

    get messageText(): string | null {
      if (!message) return null;
      if (message.kind === "duplicate") return t("acctMenu.duplicate");
      if (message.kind === "policy") return t("acctMenu.policyBlocked");
      return message.text;
    },

    get entries(): ClaudeAccountEntry[] {
      return (state?.accounts ?? []).filter((a) => a.id !== waitingId).map((a) => {
        const plan = a.subscriptionType ? a.subscriptionType[0].toUpperCase() + a.subscriptionType.slice(1) : "";
        return {
          id: a.id,
          title: claudeAccountName(a),
          subtitle: a.loggedIn
            ? [plan, a.orgName].filter(Boolean).join(" · ")
            : t("acctMenu.loginRequired"),
          isDefault: a.id === SYSTEM_ID,
          isActive: a.id === state?.activeId,
          needsLogin: !a.loggedIn,
          canRemove: a.id !== SYSTEM_ID,
          quotaRemaining: a.loggedIn ? a.quotaRemaining : null,
        };
      });
    },

    /** `identities` also asks Claude Code who each account is signed in as. */
    async reload(identities = false): Promise<void> {
      const before = JSON.stringify(state);
      for (const name of identities ? ["list", "refresh"] : ["list"]) {
        try {
          apply(await deps.action(name));
        } catch (error) {
          if (!state) fail(error);
        }
      }
      if (JSON.stringify(state) !== before || message) deps.repaint();
    },

    /** Resolves to true when the menu can close (no follow-up to show). */
    async switchTo(id: string): Promise<boolean> {
      message = null;
      try {
        apply(await deps.action("switch", id));
      } catch (error) {
        fail(error);
        deps.repaint();
        return false;
      }
      terminalPrompt = !state?.wrapperInstalled && deps.storage.getItem(PROMPT_DISMISSED_KEY) !== "true";
      deps.repaint();
      return !terminalPrompt;
    },

    async enableTerminal(): Promise<void> {
      message = null;
      try {
        apply(await deps.action("terminal"));
        terminalPrompt = false;
      } catch (error) {
        fail(error);
      }
      deps.repaint();
    },

    dismissTerminalPrompt(): void {
      deps.storage.setItem(PROMPT_DISMISSED_KEY, "true");
      terminalPrompt = false;
      message = null;
      deps.repaint();
    },

    async addAccount(): Promise<void> {
      if (busy || waitingId) return;
      message = null;
      busy = true;
      deps.repaint();
      let id: string | null = null;
      try {
        const next = await deps.action("add");
        id = next.createdId;
        if (id) newAccounts.add(id);
        apply(next);
      } catch (error) {
        fail(error);
      }
      busy = false;
      if (id) await startLogin(id);
      else deps.repaint();
    },

    startLogin,

    async cancelLogin(): Promise<void> {
      const id = waitingId;
      if (!id) return;
      waitingId = null;
      loginRun += 1;
      deps.repaint();
      if (!newAccounts.delete(id)) return;
      if (account(id)?.loggedIn) await deps.action("keep", id).then(apply, () => {});
      else await discard(id);
    },

    askRemove(id: string | null): void {
      pendingRemovalId = id;
      deps.repaint();
    },

    async remove(id: string): Promise<void> {
      if (busy) return;
      busy = true;
      message = null;
      deps.repaint();
      try {
        apply(await deps.action("remove", id));
        newAccounts.delete(id);
      } catch (error) {
        fail(error);
      }
      busy = false;
      pendingRemovalId = null;
      deps.repaint();
    },
  };
}
