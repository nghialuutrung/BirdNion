// State behind the Codex account strip and menu — port of macOS
// `CodexAccountMenuModel` (QuotaPanel.swift). No Tauri or DOM imports, so it
// can be tested with fakes.

import type { AccountEntry } from "./account-menu";
import { t } from "./i18n";

export type CodexAccount = { id: string; email?: string | null; isSystem: boolean };

export type CodexAccountState = {
  accounts: CodexAccount[];
  /** Account BirdNion reads quota from. */
  activeId: string;
  /** Account installed in the Codex CLI; null while it has its own login. */
  cliId?: string | null;
  quotaSnapshots?: Record<string, { remainingPct?: number | null; plan?: string | null }>;
};

export type CodexAccountModelDeps<State extends CodexAccountState> = {
  list(): Promise<State>;
  switchTo(id: string): Promise<State>;
  /** Resolves once `codex login` in the browser is done. */
  add(): Promise<State>;
  remove(account: CodexAccount): Promise<State>;
  /** The account quota is read from changed outside a switch or removal. */
  changed(state: State): Promise<void>;
  repaint(): void;
};

/** Whether `account` is the one the Codex CLI is signed in to. */
function isInstalled(state: CodexAccountState, account: CodexAccount): boolean {
  return account.isSystem ? !state.cliId : account.id === state.cliId;
}

/** Strip value: the installed account's email, or "Account N" when personal
 * info is hidden or the email is unknown. */
export function codexStripValue(state: CodexAccountState | null, hidePersonal: boolean): string {
  const index = state?.accounts.findIndex((account) => isInstalled(state, account)) ?? -1;
  const email = hidePersonal ? "" : state?.accounts[index]?.email?.trim();
  return email || `${t("provider.accountGeneric")} ${Math.max(0, index) + 1}`;
}

export function createCodexAccountModel<State extends CodexAccountState>(deps: CodexAccountModelDeps<State>) {
  let state: State | null = null;
  let busy = false;
  let adding = false;
  let pendingRemovalId: string | null = null;
  let error: string | null = null;

  /** Runs a switch or removal; resolves to whether it worked. */
  const mutate = async (operation: () => Promise<State>): Promise<boolean> => {
    if (busy || adding) return false;
    busy = true;
    error = null;
    deps.repaint();
    try {
      state = await operation();
    } catch (reason) {
      error = String(reason);
    }
    busy = false;
    pendingRemovalId = null;
    deps.repaint();
    return error === null;
  };

  return {
    get state() { return state; },
    get busy() { return busy; },
    get adding() { return adding; },
    get pendingRemovalId() { return pendingRemovalId; },

    get messageText(): string | null {
      return error?.includes("duplicate-account") ? t("acctMenu.duplicate") : error;
    },

    get entries(): AccountEntry[] {
      const current = state;
      if (!current) return [];
      return current.accounts.map((account) => {
        const snapshot = current.quotaSnapshots?.[account.id];
        return {
          id: account.id,
          title: account.email?.trim()
            || t(account.isSystem ? "provider.systemAccount" : "provider.accountGeneric"),
          subtitle: snapshot?.plan ?? "",
          isDefault: account.isSystem,
          isActive: isInstalled(current, account),
          needsLogin: false,
          canRemove: !account.isSystem || current.accounts.length > 1,
          quotaRemaining: snapshot?.remainingPct ?? null,
        };
      });
    },

    removeConfirmText(entry: AccountEntry): string {
      return entry.isDefault
        ? t("provider.removeSystemAccountMessage")
        : t("acctMenu.removeConfirm", { name: entry.title });
    },

    async reload(): Promise<void> {
      try {
        const next = await deps.list();
        // A list started before a switch must not undo what it shows.
        if (busy) return;
        const same = JSON.stringify(next) === JSON.stringify(state);
        state = next;
        if (!same) deps.repaint();
      } catch (reason) {
        if (state) return;
        error = String(reason);
        deps.repaint();
      }
    },

    /** Resolves to true when the menu can close. */
    switchTo: (id: string) => mutate(() => deps.switchTo(id)),

    async remove(id: string): Promise<void> {
      const account = state?.accounts.find((candidate) => candidate.id === id);
      if (account) await mutate(() => deps.remove(account));
    },

    async addAccount(): Promise<void> {
      if (busy || adding) return;
      adding = true;
      error = null;
      deps.repaint();
      const before = state?.activeId;
      try {
        const next = await deps.add();
        state = next;
        if (next.activeId !== before) await deps.changed(next).catch(() => {});
      } catch (reason) {
        error = String(reason);
      }
      adding = false;
      deps.repaint();
    },

    askRemove(id: string | null): void {
      pendingRemovalId = id;
      deps.repaint();
    },
  };
}
