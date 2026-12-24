// Codex account strip under the provider header, and the menu it opens —
// port of macOS `CodexAccountStrip` / `CodexAccountMenu` (QuotaPanel.swift).

import { invoke } from "@tauri-apps/api/core";
import {
  accountRow, addButton, createAccountStrip, errorNote, menuFooter, note, waitingRow,
} from "./account-menu";
import { codexStripValue, createCodexAccountModel } from "./codex-account-model";
import { t } from "./i18n";
import { isHidePersonalInfo } from "./settings-about";
import {
  notifySettingsChanged,
  performCodexAccountMutation,
  type CodexAccountsState,
} from "./settings-codex-accounts";

const mutation = async (command: string, args?: { id: string }): Promise<CodexAccountsState> => {
  const state = await performCodexAccountMutation(() => invoke<CodexAccountsState>(command, args));
  await notifySettingsChanged(state).catch(() => {});
  return state;
};

/** Module-level, so a pending sign-in outlives popover repaints. */
const model = createCodexAccountModel<CodexAccountsState>({
  list: () => invoke("codex_accounts_list"),
  switchTo: (id) => mutation("codex_account_switch_cli", { id }),
  add: () => invoke("codex_account_add"),
  remove: ({ id, isSystem }) => isSystem
    ? mutation("codex_account_remove_system")
    : mutation("codex_account_remove", { id }),
  changed: (state) => performCodexAccountMutation(() => notifySettingsChanged(state)),
  repaint: () => strip.paint(),
});

function menu(): HTMLElement[] {
  const parts = model.entries.map((entry) => accountRow(entry, {
    busy: model.busy || model.adding,
    confirmingRemoval: model.pendingRemovalId === entry.id,
    removeConfirmText: model.removeConfirmText(entry),
    onSwitch: () => { void model.switchTo(entry.id).then((done) => { if (done) strip.setOpen(false); }); },
    onAskRemove: (ask) => model.askRemove(ask ? entry.id : null),
    onConfirmRemove: () => { void model.remove(entry.id); },
  }));
  if (model.adding) parts.push(waitingRow());
  else if (model.entries.length === 1) parts.push(note("person.2", t("acctMenu.singleHint")));
  if (model.messageText) parts.push(errorNote(model.messageText));
  parts.push(
    addButton(model.adding || model.busy, () => { void model.addAccount(); }),
    menuFooter(t("acctMenu.codexFooter"), true),
  );
  return parts;
}

const strip = createAccountStrip({
  value: () => codexStripValue(model.state, isHidePersonalInfo()),
  menu,
  loaded: () => model.state !== null,
  reload: () => { void model.reload(); },
  closed: () => model.askRemove(null),
});

/** The strip for the Codex tab. */
export const codexAccountStrip = strip.mount;
