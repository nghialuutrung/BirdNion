// Claude account strip under the provider header, and the menu it opens —
// port of macOS `ClaudeAccountStrip` / `ClaudeAccountMenu` (QuotaPanel.swift).

import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import {
  accountRow,
  addButton,
  createAccountStrip,
  errorNote,
  iconButton,
  menuFooter,
  note,
  textButton,
  waitingRow,
} from "./account-menu";
import { t } from "./i18n";
import { isHidePersonalInfo } from "./settings-about";
import { CLAUDE_ACCOUNT_CHANGED_EVENT } from "./claude-accounts";
import { claudeStripValue, createClaudeAccountModel, type ClaudeAccountState } from "./claude-account-model";

/** Module-level, so a pending sign-in keeps polling while the popover is
 * hidden or repainted. */
const model = createClaudeAccountModel({
  action: (action, value = "") => invoke<ClaudeAccountState>("claude_account_action", { action, value }),
  changed: () => emit(CLAUDE_ACCOUNT_CHANGED_EVENT),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  storage: localStorage,
  repaint: () => strip.paint(),
});

function menu(): HTMLElement[] {
  const state = model.state;
  const parts: HTMLElement[] = [];
  if (state?.backendName) {
    parts.push(note("exclamationmark.triangle", t("acctMenu.backendNotice", { name: state.backendName }), true));
  }
  parts.push(...model.entries.map((entry) => accountRow(entry, {
    busy: model.busy,
    loginDisabled: model.waiting,
    confirmingRemoval: model.pendingRemovalId === entry.id,
    removeConfirmText: t("acctMenu.removeConfirm", { name: entry.title }),
    onSwitch: () => { void model.switchTo(entry.id).then((done) => { if (done) strip.setOpen(false); }); },
    onLogin: () => { void model.startLogin(entry.id); },
    onAskRemove: (ask) => model.askRemove(ask ? entry.id : null),
    onConfirmRemove: () => { void model.remove(entry.id); },
  })));
  if (model.waiting) parts.push(waitingRow(() => { void model.cancelLogin(); }));
  if (model.terminalPrompt) {
    const file = document.documentElement.dataset.platform === "windows" ? "PowerShell profile.ps1" : "~/.bashrc";
    parts.push(note("terminal", t("acctMenu.terminalPrompt", { file }), false, [
      textButton(t("acctMenu.enableTerminal"), "enable", true, () => { void model.enableTerminal(); }),
      textButton(t("acctMenu.quotaOnly"), "quota-only", false, () => {
        model.dismissTerminalPrompt();
        strip.setOpen(false);
      }),
    ]));
  } else if (state?.accounts.length === 1 && !model.waiting) {
    parts.push(note("person.2", t("acctMenu.singleHint")));
  }
  if (model.messageText) parts.push(errorNote(model.messageText));
  parts.push(addButton(model.waiting || model.busy, () => { void model.addAccount(); }));

  const installed = state?.wrapperInstalled === true;
  parts.push(menuFooter(
    t(installed ? "acctMenu.claudeFooter" : "acctMenu.claudeFooterOff"),
    installed,
    state && !installed && !model.terminalPrompt
      ? iconButton("power", t("acctMenu.enableTerminal"), "enable", () => { void model.enableTerminal(); })
      : undefined,
  ));
  return parts;
}

const strip = createAccountStrip({
  value: () => claudeStripValue(model.state, isHidePersonalInfo()),
  menu,
  loaded: () => model.state !== null,
  reload: (opening) => { void model.reload(opening); },
  closed: () => model.askRemove(null),
});

/** The strip for the Claude tab. */
export const claudeAccountStrip = strip.mount;
