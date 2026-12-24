// Account strip under a provider's header and the parts of the menu it opens —
// port of macOS `AccountSwitchStrip` / `AccountMenuRowView` (QuotaPanel.swift).
// Claude and Codex each build their own menu from these.

import { t } from "./i18n";
import { quotaTone } from "./provider-tab";
import { settingsIcon, type SettingsIconId } from "./settings-icons";

export type AccountEntry = {
  id: string;
  title: string;
  subtitle: string;
  isDefault: boolean;
  isActive: boolean;
  needsLogin: boolean;
  canRemove: boolean;
  quotaRemaining: number | null;
};

export function el(tag: string, className: string, text?: string): HTMLElement {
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

export function iconButton(
  icon: SettingsIconId, help: string, key: string, onClick: () => void,
  { tone = "", disabled = false } = {},
): HTMLButtonElement {
  const node = button(`acct-icon-btn ${tone}`.trim(), key, onClick, disabled);
  node.title = help;
  node.setAttribute("aria-label", help);
  node.append(settingsIcon(icon, "acct-icon"));
  return node;
}

export function textButton(title: string, key: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const node = button(`acct-text-btn${primary ? " primary" : ""}`, key, onClick);
  node.textContent = title;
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

export type AccountRowActions = {
  /** A switch or removal is running. */
  busy: boolean;
  /** A sign-in is pending, so no other may start. */
  loginDisabled?: boolean;
  confirmingRemoval: boolean;
  removeConfirmText: string;
  onSwitch(): void;
  onLogin?(): void;
  /** Asks for confirmation (`true`) or withdraws the question. */
  onAskRemove(ask: boolean): void;
  onConfirmRemove(): void;
};

export function accountRow(entry: AccountEntry, actions: AccountRowActions): HTMLElement {
  const { busy } = actions;
  const row = el("div", "acct-row");
  if (actions.confirmingRemoval) {
    row.append(
      plate("exclamationmark.triangle", "critical"),
      el("span", "acct-text", actions.removeConfirmText),
      iconButton("xmark", t("acctMenu.cancel"), "cancel-remove", () => actions.onAskRemove(false),
        { tone: "secondary", disabled: busy }),
      iconButton("trash", t("acctMenu.remove"), "confirm-remove", actions.onConfirmRemove,
        { tone: "critical filled", disabled: busy }),
    );
    return row;
  }
  if (!entry.isActive && !entry.needsLogin && !busy) {
    row.classList.add("switchable");
    row.addEventListener("click", actions.onSwitch);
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
      () => actions.onLogin?.(), { disabled: busy || actions.loginDisabled === true }));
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
        `switch-${entry.id}`, actions.onSwitch, { disabled: busy }));
    }
  }

  if (entry.canRemove) {
    row.append(iconButton("trash", t("acctMenu.removeHelp"), `remove-${entry.id}`,
      () => actions.onAskRemove(true), { tone: "critical acct-trash", disabled: busy }));
  } else {
    row.append(el("span", "acct-plate")); // keeps the columns aligned
  }
  return row;
}

/** "Waiting for sign-in…", with a cancel button when the wait can be ended. */
export function waitingRow(onCancel?: () => void): HTMLElement {
  const row = el("div", "acct-row");
  const spinner = el("span", "acct-plate");
  spinner.append(el("span", "acct-spinner"));
  const names = el("span", "acct-names");
  names.setAttribute("role", "status");
  names.append(el("span", "acct-title", t("acctMenu.waiting")), el("span", "acct-hint", t("acctMenu.waitingHint")));
  row.append(spinner, names);
  if (onCancel) {
    row.append(iconButton("xmark", t("acctMenu.cancel"), "cancel-login", onCancel, { tone: "secondary" }));
  }
  return row;
}

export function note(
  icon: SettingsIconId, text: string, warning = false, actions: HTMLElement[] = [],
): HTMLElement {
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

export function errorNote(text: string): HTMLElement {
  const error = el("div", "acct-error", text);
  error.setAttribute("role", "alert");
  return error;
}

export function addButton(disabled: boolean, onAdd: () => void): HTMLElement {
  const add = button("acct-add", "add", onAdd, disabled);
  add.append(plate("plus", "dashed"), el("span", "", t("acctMenu.add")));
  return add;
}

/** Last line: whether the CLI follows the selected account. */
export function menuFooter(text: string, follows: boolean, action?: HTMLElement): HTMLElement {
  const footer = el("div", "acct-footer");
  footer.append(plate("terminal", follows ? "in-use" : ""), el("span", "acct-footer-text", text.toUpperCase()));
  if (action) footer.append(action);
  return footer;
}

/** The popover rebuilds its whole body on every refresh, so the open state
 * lives here and each strip mounted later picks it up. */
export function createAccountStrip(deps: {
  value(): string;
  menu(): HTMLElement[];
  loaded(): boolean;
  /** `opening`: the menu is being opened, not just the strip painted. */
  reload(opening: boolean): void;
  closed(): void;
}) {
  let isOpen = false;
  let host: HTMLElement | null = null;
  let onResize = () => {};
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;

  const paint = () => {
    if (!host) return;
    // Rebuilding drops keyboard focus; put it back on the same control.
    const focused = host.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.acctKey : undefined;
    const value = deps.value();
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
    if (isOpen) {
      const menu = el("div", "acct-menu");
      menu.setAttribute("role", "group");
      menu.setAttribute("aria-label", t("popoverAccounts"));
      menu.append(...deps.menu());
      host.append(menu);
    }
    if (focused) host.querySelector<HTMLElement>(`[data-acct-key="${focused}"]`)?.focus();
    onResize();
  };

  const setOpen = (open: boolean) => {
    if (open === isOpen) return;
    isOpen = open;
    if (open) deps.reload(true);
    else deps.closed();
    paint();
  };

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

  return {
    paint,
    setOpen,
    /** A strip for the provider's tab. `resize` fires when its height may change. */
    mount(resize: () => void): HTMLElement {
      host = el("div", "acct-switch");
      onResize = () => {};
      paint();
      onResize = resize;
      // The popover repaints many times while it loads; one read covers them.
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => deps.reload(false), deps.loaded() ? 200 : 0);
      return host;
    },
  };
}
