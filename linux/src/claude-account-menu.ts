// Claude account strip under the provider header, and the menu it opens —
// port of macOS `AccountSwitchStrip` / `ClaudeAccountMenu` (QuotaPanel.swift).

import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { t } from "./i18n";
import { quotaTone } from "./provider-tab";
import { isHidePersonalInfo } from "./settings-about";
import { settingsIcon, type SettingsIconId } from "./settings-icons";
import { CLAUDE_ACCOUNT_CHANGED_EVENT } from "./claude-accounts";
import {
  claudeStripValue,
  createClaudeAccountModel,
  type ClaudeAccountEntry,
  type ClaudeAccountState,
} from "./claude-account-model";

/** The popover rebuilds its whole body on every refresh, so the menu's state
 * lives here and each new strip picks it up. A pending sign-in also keeps
 * polling while the popover is hidden. */
let isOpen = false;
let host: HTMLElement | null = null;
let onResize = () => {};
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

const model = createClaudeAccountModel({
  action: (action, value = "") => invoke<ClaudeAccountState>("claude_account_action", { action, value }),
  changed: () => emit(CLAUDE_ACCOUNT_CHANGED_EVENT),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  storage: localStorage,
  repaint: () => paint(),
});

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** CSS can only cut the end of a line. Keeping the last characters apart cuts
 * the middle instead, so two emails on one domain stay distinguishable. */
function middleEllipsis(className: string, text: string): HTMLElement {
  const node = el("span", `${className} acct-middle`);
  node.title = text;
  const characters = Array.from(text);
  const tail = characters.length > 16 ? 8 : 0;
  node.append(el("span", "acct-middle-head", characters.slice(0, characters.length - tail).join("")));
  if (tail) node.append(el("span", "", characters.slice(-tail).join("")));
  return node;
}

function button(className: string, key: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const node = el("button", className) as HTMLButtonElement;
  node.type = "button";
  node.disabled = disabled;
  node.dataset.acctKey = key;
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return node;
}

function iconButton(
  icon: SettingsIconId, help: string, key: string, onClick: () => void,
  { tone = "", disabled = false } = {},
): HTMLButtonElement {
  const node = button(`acct-icon-btn ${tone}`.trim(), key, onClick, disabled);
  node.title = help;
  node.setAttribute("aria-label", help);
  node.append(settingsIcon(icon, "acct-icon"));
  return node;
}

function plate(icon: SettingsIconId, className = ""): HTMLElement {
  const node = el("span", `acct-plate ${className}`.trim());
  node.append(settingsIcon(icon, "acct-icon"));
  return node;
}

function gauge(remaining: number | null): HTMLElement {
  const node = el("span", "acct-gauge");
  if (remaining === null) return node;
  const pct = Math.max(0, Math.min(100, Math.round(remaining)));
  node.classList.add(quotaTone(pct));
  const track = el("span", "acct-gauge-track");
  const fill = el("span", "acct-gauge-fill");
  fill.style.width = `${pct}%`;
  track.append(fill);
  node.append(track, el("span", "acct-gauge-value", `${pct}%`));
  return node;
}

function confirmRow(entry: ClaudeAccountEntry): HTMLElement {
  const row = el("div", "acct-row");
  row.append(
    plate("exclamationmark.triangle", "critical"),
    el("span", "acct-text", t("acctMenu.removeConfirm", { name: entry.title })),
    iconButton("xmark", t("acctMenu.cancel"), "cancel-remove", () => model.askRemove(null),
      { tone: "secondary", disabled: model.busy }),
    iconButton("trash", t("acctMenu.remove"), "confirm-remove", () => { void model.remove(entry.id); },
      { tone: "critical filled", disabled: model.busy }),
  );
  return row;
}

function accountRow(entry: ClaudeAccountEntry): HTMLElement {
  if (model.pendingRemovalId === entry.id) return confirmRow(entry);
  const row = el("div", "acct-row");
  const doSwitch = () => {
    void model.switchTo(entry.id).then((done) => { if (done) setOpen(false); });
  };
  if (!entry.isActive && !entry.needsLogin && !model.busy) {
    row.classList.add("switchable");
    row.addEventListener("click", doSwitch);
  }

  row.append(el("span", `acct-plate acct-monogram${entry.isActive ? " active" : ""}`,
    (Array.from(entry.title)[0] ?? "").toUpperCase()));

  const names = el("span", "acct-names");
  names.append(middleEllipsis(`acct-title${entry.isActive ? " active" : ""}`, entry.title));
  const meta = [entry.subtitle, entry.isDefault ? t("acctMenu.default") : ""].filter(Boolean).join(" · ");
  if (meta) names.append(el("span", `acct-meta${entry.needsLogin ? " warning" : ""}`, meta.toUpperCase()));
  row.append(names);

  if (entry.needsLogin) {
    row.append(iconButton("person.badge.key", t("acctMenu.login"), `login-${entry.id}`,
      () => { void model.startLogin(entry.id); }, { disabled: model.busy || model.waiting }));
  } else {
    row.append(gauge(entry.quotaRemaining));
    if (entry.isActive) {
      const mark = plate("checkmark.circle.fill", "in-use");
      mark.title = t("acctMenu.inUse");
      mark.setAttribute("role", "img");
      mark.setAttribute("aria-label", t("acctMenu.inUse"));
      row.append(mark);
    } else {
      row.append(iconButton("arrow.left.arrow.right", t("acctMenu.switchTo", { name: entry.title }),
        `switch-${entry.id}`, doSwitch, { disabled: model.busy }));
    }
  }

  if (entry.canRemove) {
    row.append(iconButton("trash", t("acctMenu.removeHelp"), `remove-${entry.id}`,
      () => model.askRemove(entry.id), { tone: "critical acct-trash", disabled: model.busy }));
  } else {
    row.append(el("span", "acct-plate")); // keeps the columns aligned
  }
  return row;
}

function waitingRow(): HTMLElement {
  const row = el("div", "acct-row");
  const spinner = el("span", "acct-plate");
  spinner.append(el("span", "acct-spinner"));
  const names = el("span", "acct-names");
  names.setAttribute("role", "status");
  names.append(el("span", "acct-title", t("acctMenu.waiting")), el("span", "acct-hint", t("acctMenu.waitingHint")));
  row.append(spinner, names, iconButton("xmark", t("acctMenu.cancel"), "cancel-login",
    () => { void model.cancelLogin(); }, { tone: "secondary" }));
  return row;
}

function note(icon: SettingsIconId, text: string, warning = false, actions: HTMLElement[] = []): HTMLElement {
  const node = el("div", `acct-note${warning ? " warning" : ""}`);
  const body = el("div", "acct-note-body");
  body.append(el("span", "", text));
  if (actions.length) {
    const row = el("div", "acct-note-actions");
    row.append(...actions);
    body.append(row);
  }
  node.append(plate(icon), body);
  return node;
}

function textButton(title: string, key: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const node = button(`acct-text-btn${primary ? " primary" : ""}`, key, onClick);
  node.textContent = title;
  return node;
}

function menu(): HTMLElement {
  const node = el("div", "acct-menu");
  node.setAttribute("role", "group");
  node.setAttribute("aria-label", t("popoverAccounts"));
  const state = model.state;

  if (state?.backendName) {
    node.append(note("exclamationmark.triangle", t("acctMenu.backendNotice", { name: state.backendName }), true));
  }
  node.append(...model.entries.map(accountRow));
  if (model.waiting) node.append(waitingRow());
  if (model.terminalPrompt) {
    const file = document.documentElement.dataset.platform === "windows" ? "PowerShell profile.ps1" : "~/.bashrc";
    node.append(note("terminal", t("acctMenu.terminalPrompt", { file }), false, [
      textButton(t("acctMenu.enableTerminal"), "enable", true, () => { void model.enableTerminal(); }),
      textButton(t("acctMenu.quotaOnly"), "quota-only", false, () => {
        model.dismissTerminalPrompt();
        setOpen(false);
      }),
    ]));
  } else if (state?.accounts.length === 1 && !model.waiting) {
    node.append(note("person.2", t("acctMenu.singleHint")));
  }
  if (model.messageText) {
    const error = el("div", "acct-error", model.messageText);
    error.setAttribute("role", "alert");
    node.append(error);
  }

  const add = button("acct-add", "add", () => { void model.addAccount(); }, model.waiting || model.busy);
  add.append(plate("plus", "dashed"), el("span", "", t("acctMenu.add")));
  node.append(add);

  const installed = state?.wrapperInstalled === true;
  const footer = el("div", "acct-footer");
  footer.append(
    plate("terminal", installed ? "in-use" : ""),
    el("span", "acct-footer-text", t(installed ? "acctMenu.claudeFooter" : "acctMenu.claudeFooterOff").toUpperCase()),
  );
  if (state && !installed && !model.terminalPrompt) {
    footer.append(iconButton("power", t("acctMenu.enableTerminal"), "enable", () => { void model.enableTerminal(); }));
  }
  node.append(footer);
  return node;
}

function paint(): void {
  if (!host) return;
  // Rebuilding drops keyboard focus; put it back on the same control.
  const focused = host.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset.acctKey : undefined;
  const value = claudeStripValue(model.state, isHidePersonalInfo());
  const strip = button(`acct-strip${isOpen ? " open" : ""}`, "strip", () => setOpen(!isOpen));
  strip.title = t("acctMenu.chipHelp");
  strip.setAttribute("aria-label", `${t("acctMenu.chipHelp")}: ${value}`);
  strip.setAttribute("aria-expanded", String(isOpen));
  strip.append(
    el("span", "acct-eyebrow", t("popoverAccounts").toUpperCase()),
    settingsIcon("person", "acct-strip-person"),
    middleEllipsis("acct-value", value),
    settingsIcon("chevron.up.chevron.down", "acct-strip-chevron"),
  );
  host.replaceChildren(strip);
  if (isOpen) host.append(menu());
  if (focused) host.querySelector<HTMLElement>(`[data-acct-key="${focused}"]`)?.focus();
  onResize();
}

function setOpen(open: boolean): void {
  if (open === isOpen) return;
  isOpen = open;
  if (open) void model.reload(true);
  else model.askRemove(null);
  paint();
}

window.addEventListener("pointerdown", (event) => {
  if (isOpen && !host?.contains(event.target as Node)) setOpen(false);
}, true);
window.addEventListener("keydown", (event) => {
  if (!isOpen || event.key !== "Escape") return;
  event.preventDefault();
  setOpen(false);
  host?.querySelector<HTMLElement>(".acct-strip")?.focus();
});
// Opening the browser or another window hides the popover, menu included.
window.addEventListener("blur", () => setOpen(false));

/** The strip for the Claude tab. `resize` fires when its height may change. */
export function claudeAccountStrip(resize: () => void): HTMLElement {
  host = el("div", "acct-switch");
  onResize = () => {};
  paint();
  onResize = resize;
  // The popover repaints many times while it loads; one read covers them.
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => { void model.reload(); }, model.state ? 200 : 0);
  return host;
}
