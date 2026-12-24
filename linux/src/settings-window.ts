// Dedicated Settings window — port of macOS SettingsSceneRoot (920×620):
// vertical sidebar (General / Providers / AI Coding / Advanced / About)
// + instrument hairline panes. Display folded into General; Debug into Advanced.

import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getTrayMetric, QUOTA_REQUEST, QUOTA_SNAPSHOT, TRAY_METRIC_KEY,
  type QuotaSnapshot, type TrayMetric } from "./live-quota";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { t, currentLang, langPreference, setLang, SUPPORTED_LANGS, type LangPreference } from "./i18n";
import {
  getPollSeconds, setPollSeconds, isManualRefresh, isRefreshOnOpenEnabled,
  setRefreshOnOpenEnabledPublic, isProviderStorageEnabled, setProviderStorageEnabledPublic,
  isStatusChecksEnabled, setStatusChecksEnabled,
  isSessionNotifyEnabled, setSessionNotifyEnabled,
  isQuotaWarnEnabled, setQuotaWarnEnabled,
  getQuotaWarnL1, setQuotaWarnL1, getQuotaWarnL2, setQuotaWarnL2,
  isShowTrayPercentEnabled, setShowTrayPercentEnabled,
  isHidePersonalInfo, setHidePersonalInfo,
  getMonthlyBudgetUsd, setMonthlyBudgetUsd,
  getProviderBudgetUsd, setProviderBudgetUsd,
  REFRESH_OPTIONS, aboutSection, TRAY_DISPLAY_CHANGED_EVENT,
} from "./settings-about";
import type { UsageSourceId, BudgetPeriod } from "./usage";
import { budgetPeriod, setBudgetPeriod } from "./usage";
import { isWeeklyDigestEnabled, setWeeklyDigestEnabled } from "./weekly-digest";
import { providersPane } from "./settings-tab";
import { claudeCodePane } from "./claude-code-pane";
import { isClaudeCodeSupported } from "./claude-code";
import { settingsIcon, type SettingsIconId } from "./settings-icons";
import { getAppearance, setAppearance, type Appearance } from "./theme";
import { insightsPane } from "./insights-pane";
import { actionCenterPane, latestIssueCount, ACTION_CENTER_UPDATED_EVENT } from "./action-center";
import { agentsPane } from "./settings-agents";
import { popoverShortcutFromKey } from "./shortcut-keys";
import { windowLabelText } from "./window-label";
import { SETTINGS_SNAPSHOT_CHANGED_EVENT } from "./settings-persistence";
import { currencies, currencyPreference, CURRENCY_KEY, CURRENCY_EVENT, refreshCurrencyRates } from "./currency";

const TAB_KEY = "birdnion.settingsSection";

function windowsShortcutControl(vi: boolean): HTMLElement {
  const wrap = el("div", "sw-tray-metric");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sw-pill-btn sw-shortcut-pill";
  button.disabled = true;
  const feedback = el("div", "sw-row-sub");
  feedback.setAttribute("aria-live", "polite");
  wrap.append(button, feedback);
  let active: string | null = null;
  let recording = false;
  const paint = () => {
    button.textContent = recording
      ? (vi ? "Nhấn tổ hợp phím…" : "Press shortcut…")
      : (active?.replace("Super+", "Win+") ?? (vi ? "Chưa gán" : "Not assigned"));
    button.setAttribute("aria-label", (vi ? "Đổi phím tắt: " : "Change shortcut: ") + button.textContent);
  };
  void invoke<string | null>("get_popover_shortcut").then(value => {
    active = value;
    button.disabled = false;
    paint();
  }).catch(error => { feedback.textContent = String(error); });
  paint();
  button.addEventListener("click", () => {
    recording = !recording;
    feedback.textContent = "";
    paint();
  });
  button.addEventListener("blur", () => {
    recording = false;
    paint();
  });
  button.addEventListener("keydown", event => {
    if (!recording || event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      recording = false;
      paint();
      return;
    }
    const value = popoverShortcutFromKey(event);
    if (!value || event.repeat) return;
    recording = false;
    button.disabled = true;
    paint();
    void invoke("set_popover_shortcut", { value }).then(() => {
      active = value;
      void invoke("get_settings")
        .then(settings => emit(SETTINGS_SNAPSHOT_CHANGED_EVENT, settings))
        .catch(() => {});
    }).catch(error => {
      feedback.textContent = (vi ? "Không thể gán phím tắt: " : "Couldn't assign shortcut: ") + String(error);
    }).finally(() => {
      button.disabled = false;
      paint();
    });
  });
  return wrap;
}

function windowsTrayMetricControl(vi: boolean): HTMLElement {
  const wrap = el("div", "sw-tray-metric");
  const mode = document.createElement("select");
  const provider = document.createElement("select");
  const windowSelect = document.createElement("select");
  for (const select of [mode, provider, windowSelect]) select.className = "sw-select";
  mode.setAttribute("aria-label", vi ? "Chế độ quota khay" : "Tray quota mode");
  provider.setAttribute("aria-label", vi ? "Nhà cung cấp ghim" : "Pinned provider");
  windowSelect.setAttribute("aria-label", vi ? "Kỳ quota ghim" : "Pinned quota window");
  mode.add(new Option(vi ? "Quota thấp nhất" : "Lowest quota", "lowest"));
  mode.add(new Option(vi ? "Ghim nhà cung cấp" : "Pinned provider", "pinned"));
  mode.add(new Option(vi ? "Xoay mỗi 5 giây" : "Rotate every 5 seconds", "rotate"));
  let metric = getTrayMetric();
  let snapshot: QuotaSnapshot = { statuses: [], stale: [] };
  mode.value = metric.mode;
  const paint = () => {
    provider.hidden = windowSelect.hidden = mode.value !== "pinned";
    const option = (name: string, id: string) => new Option(name, id);
    provider.replaceChildren(option(vi ? "Chọn nhà cung cấp" : "Select provider", ""),
      ...snapshot.statuses.map(s => option(s.displayName, s.id)));
    if (metric.provider && !snapshot.statuses.some(s => s.id === metric.provider)) {
      provider.add(option(metric.provider, metric.provider));
    }
    provider.value = metric.provider ?? "";
    const windows = snapshot.statuses.find(s => s.id === metric.provider)?.windows ?? [];
    windowSelect.replaceChildren(option(vi ? "Kỳ thấp nhất" : "Lowest window", ""),
      ...[...new Set(windows.map(w => w.label))].map(label => option(windowLabelText(label), label)));
    if (metric.window && !windows.some(w => w.label === metric.window)) {
      windowSelect.add(option(windowLabelText(metric.window), metric.window));
    }
    windowSelect.value = metric.window ?? "";
  };
  const save = (next: TrayMetric) => {
    metric = next;
    localStorage.setItem(TRAY_METRIC_KEY, JSON.stringify(metric));
    void emit(TRAY_DISPLAY_CHANGED_EVENT, { metric }).catch(() => {});
    paint();
  };
  mode.onchange = () => save({ ...metric, mode: mode.value as TrayMetric["mode"] });
  provider.onchange = () => save({ ...metric, provider: provider.value, window: "" });
  windowSelect.onchange = () => save({ ...metric, window: windowSelect.value });
  wrap.append(mode, provider, windowSelect);
  paint();
  void listen<QuotaSnapshot>(QUOTA_SNAPSHOT, ({ payload }) => {
    snapshot = payload;
    paint();
  }).then(unlisten => requestAnimationFrame(() => {
    if (!wrap.isConnected) { unlisten(); return; }
    const observer = new MutationObserver(() => {
      if (!wrap.isConnected) { observer.disconnect(); unlisten(); }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    void emit(QUOTA_REQUEST).catch(() => {});
  })).catch(() => {});
  return wrap;
}

type SettingsTabId =
  | "general" | "actionCenter" | "providers" | "agents" | "claudeCode" | "insights"
  | "hooks" | "advanced" | "about"
  // legacy ids still routed from tray / older localStorage
  | "display" | "debug";

type NavItem = {
  id: SettingsTabId;
  icon: SettingsIconId;
  titleKey: string;
  iconBg: string;
};

/** Sidebar items — Display→General, Debug→Advanced (macOS P2). */
/** `actionCenter` cố tình KHÔNG nằm trong sidebar (macOS parity 2026-08-24):
 *  nó là danh sách việc cần sửa, mở dạng sheet từ icon ở header mỗi pane. */
const NAV: NavItem[] = [
  { id: "general", icon: "gearshape", titleKey: "settingsTabGeneral", iconBg: "#8C8C94" },
  { id: "providers", icon: "square.grid.2x2", titleKey: "settingsTabProviders", iconBg: "#2563EB" },
  { id: "agents", icon: "chart.bar", titleKey: "settingsTabAgents", iconBg: "#0F766E" },
  { id: "insights", icon: "chart.bar", titleKey: "settingsTabInsights", iconBg: "#D97706" },
  { id: "claudeCode", icon: "terminal", titleKey: "settingsTabClaudeCode", iconBg: "#8C59D9" },
  { id: "hooks", icon: "terminal", titleKey: "settingsTabHooks", iconBg: "#C25E32" },
  { id: "advanced", icon: "slider.horizontal.3", titleKey: "settingsTabAdvanced", iconBg: "#8C8C94" },
  { id: "about", icon: "info.circle", titleKey: "settingsTabAbout", iconBg: "#33A659" },
];

function normalizeTab(id: string | null): SettingsTabId {
  if (id === "display") return "general";
  if (id === "debug") return "advanced";
  // Action Center giờ là sheet: giữ pane nền là General.
  if (id === "actionCenter") return "general";
  if (NAV.some((n) => n.id === id)) return id as SettingsTabId;
  return "general";
}

function el(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function switchToggle(checked: boolean, onChange: (v: boolean) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.className = "sw-switch";
  input.checked = checked;
  input.addEventListener("change", () => onChange(input.checked));
  return input;
}

function labeledRow(
  title: string,
  subtitle: string,
  control: HTMLElement,
): HTMLElement {
  const row = el("div", "sw-row");
  const text = el("div", "sw-row-text");
  text.append(el("div", "sw-row-title", title));
  if (subtitle) text.append(el("div", "sw-row-sub", subtitle));
  row.append(text, control);
  return row;
}

/**
 * macOS SettingsCard: section header sits OUTSIDE the white card.
 */
function card(header: string | null, rows: HTMLElement[], footer?: string): HTMLElement {
  const group = el("div", "sw-group");
  if (header) group.append(el("div", "sw-section-header", header.toUpperCase()));
  const c = el("div", "sw-card");
  const body = el("div", "sw-card-body");
  rows.forEach((r, i) => {
    if (i > 0) body.append(el("div", "sw-row-divider"));
    body.append(r);
  });
  c.append(body);
  group.append(c);
  if (footer) group.append(el("div", "sw-card-footer-note", footer));
  return group;
}

function paneHeader(title: string, subtitle?: string): HTMLElement {
  const h = el("div", "sw-pane-header");
  const textCol = el("div", "sw-pane-header-text");
  textCol.append(el("div", "sw-pane-title", title));
  if (subtitle) textCol.append(el("div", "sw-pane-subtitle", subtitle));
  h.append(textCol);
  // Action Center: icon góc phải trên MỌI pane (macOS parity 2026-08-24) —
  // ✓ khi sạch, ⚠ + số khi có việc; bấm mở sheet.
  h.append(actionCenterIconButton());
  return h;
}

/** Nút icon mở sheet Action Center; tự cập nhật badge sau khi đếm xong. */
function actionCenterIconButton(): HTMLElement {
  const button = el("button", "sw-action-center-icon");
  const icon = el("span", "sw-action-center-glyph", "✓");
  const count = el("span", "sw-action-center-count");
  button.append(icon, count);
  button.title = t("actionCenterOpen");
  button.addEventListener("click", () => { void openActionCenterSheet(); });
  const paintBadge = () => {
    const n = latestIssueCount();
    if (n == null) return;   // chưa có snapshot: giữ trạng thái trung tính
    button.classList.toggle("has-issues", n > 0);
    icon.textContent = n > 0 ? "!" : "✓";
    count.textContent = n > 0 ? String(n) : "";
    button.title = n > 0
      ? `${t("actionCenterOpen")}: ${t("actionCenterIssues", { n })}`
      : `${t("actionCenterOpen")}: ${t("actionCenterNoIssues")}`;
  };
  paintBadge();
  void import("@tauri-apps/api/event")
    .then(({ listen }) => listen(ACTION_CENTER_UPDATED_EVENT, paintBadge))
    .catch(() => { /* badge chỉ là phụ trợ */ });
  return button;
}

/** Sheet Action Center — thay cho mục sidebar cũ. */
async function openActionCenterSheet(): Promise<void> {
  const existing = document.querySelector(".sw-sheet-backdrop");
  if (existing) existing.remove();
  const backdrop = el("div", "sw-sheet-backdrop");
  const sheet = el("div", "sw-sheet");
  const head = el("div", "sw-sheet-head");
  head.append(el("div", "sw-sheet-title", t("actionCenterOpen")));
  const close = el("button", "sw-sheet-close", "✕");
  close.addEventListener("click", () => backdrop.remove());
  head.append(close);
  const bodyWrap = el("div", "sw-sheet-body");
  sheet.append(head, bodyWrap);
  backdrop.append(sheet);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) backdrop.remove();
  });
  document.body.append(backdrop);
  const pane = await actionCenterPane((providerId, target) => {
    localStorage.setItem("birdnion.selectedProvider", providerId);
    localStorage.setItem("birdnion.providerRemediationTarget", target);
    backdrop.remove();
    window.dispatchEvent(new CustomEvent("birdnion-settings-section", { detail: "providers" }));
  });
  bodyWrap.append(pane);
}

function page(...children: HTMLElement[]): HTMLElement {
  const p = el("div", "settings-page");
  for (const c of children) p.append(c);
  return p;
}

type AgentValues = Record<string, string | boolean>;

type HookRule = {
  id: string; enabled: boolean; event: string; provider: string | null;
  threshold: number | null; executable: string; arguments: string[]; timeoutSeconds: number;
};

async function hooksPane(): Promise<HTMLElement> {
  const vi = currentLang() === "vi";
  const hooks = await invoke<{ enabled: boolean; events: HookRule[] }>("get_hooks");
  const settings = await invoke<{ providers: { id: string; displayName?: string }[] }>("get_settings");
  const status = el("div", "sw-card-footer-note");
  status.setAttribute("role", "status");
  const events = [
    ["usage_updated", vi ? "Cập nhật hạn mức" : "Usage updated"],
    ["quota_low", vi ? "Hạn mức thấp" : "Quota low"],
    ["quota_reached", vi ? "Hết hạn mức" : "Quota reached"],
    ["quota_reset", vi ? "Đặt lại hạn mức" : "Quota reset"],
    ["refresh_failed", vi ? "Làm mới thất bại" : "Refresh failed"],
    ["provider_recovered", vi ? "Nhà cung cấp phục hồi" : "Provider recovered"],
  ];
  const rules = el("div", "");
  const actions = el("div", "hooks-actions");
  const button = (label: string, act: () => void) => {
    const control = document.createElement("button");
    control.type = "button";
    control.className = "sw-pill-btn";
    control.textContent = label;
    control.addEventListener("click", act);
    return control;
  };
  const input = (label: string, value: string, change: (value: string) => void) => {
    const control = document.createElement("input");
    control.className = "settings-input settings-input-wide";
    control.setAttribute("aria-label", label);
    control.value = value;
    control.addEventListener("input", () => change(control.value));
    return control;
  };
  const select = (label: string, value: string, options: string[][], change: (value: string) => void) => {
    const control = document.createElement("select");
    control.className = "sw-select";
    control.setAttribute("aria-label", label);
    for (const [key, name] of options) control.add(new Option(name, key));
    control.value = value;
    control.addEventListener("change", () => change(control.value));
    return control;
  };
  const pendingArguments = new Map<string, string>();
  const draw = () => {
    rules.replaceChildren();
    if (!hooks.events.length) {
      rules.append(el("div", "sw-card-footer-note", vi ? "Chưa có quy tắc hook." : "No hook rules yet."));
    }
    for (const [index, rule] of hooks.events.entries()) {
      const eventLabel = vi ? "Sự kiện" : "Event";
      const providerLabel = vi ? "Nhà cung cấp" : "Provider";
      const pathLabel = vi ? "Tệp thực thi" : "Executable";
      const argsLabel = vi ? "Đối số" : "Arguments";
      const timeoutLabel = vi ? "Thời gian chờ (giây)" : "Timeout (seconds)";
      const thresholdLabel = vi ? "Ngưỡng đã dùng (%)" : "Usage threshold (%)";
      const threshold = input(thresholdLabel, rule.threshold === null ? "" : String(Math.round(rule.threshold * 10000) / 100), value => {
        rule.threshold = value.trim() ? Number(value) / 100 : null;
      });
      const thresholdRow = labeledRow(thresholdLabel,
        vi ? "Để trống để dùng ngưỡng cảnh báo hạn mức." : "Leave blank to use quota warning thresholds.", threshold);
      thresholdRow.style.display = rule.event === "quota_low" ? "" : "none";
      const providerOptions = [["", vi ? "Bất kỳ nhà cung cấp" : "Any provider"],
        ...settings.providers.map(p => [p.id, p.displayName || p.id])];
      if (rule.provider && !providerOptions.some(([id]) => id === rule.provider)) {
        providerOptions.push([rule.provider, rule.provider]);
      }
      const enabled = switchToggle(rule.enabled, value => { rule.enabled = value; });
      enabled.setAttribute("aria-label", vi ? "Bật quy tắc" : "Enable rule");
      rules.append(card(`${vi ? "Quy tắc" : "Rule"} ${index + 1}`, [
        labeledRow(vi ? "Bật quy tắc" : "Enable rule", "", enabled),
        labeledRow(eventLabel, "", select(eventLabel, rule.event, events, value => {
          rule.event = value;
          thresholdRow.style.display = value === "quota_low" ? "" : "none";
        })),
        labeledRow(providerLabel, "", select(providerLabel, rule.provider ?? "", providerOptions, value => {
          rule.provider = value || null;
        })),
        thresholdRow,
        labeledRow(pathLabel, vi ? "Đường dẫn tuyệt đối; Windows yêu cầu tệp .exe." : "Absolute path; Windows requires an .exe file.",
          input(pathLabel, rule.executable, value => { rule.executable = value.trim(); })),
        labeledRow(argsLabel, vi ? "Mảng JSON, ví dụ [\"--notify\"]." : "JSON array, e.g. [\"--notify\"].",
          input(argsLabel, pendingArguments.get(rule.id) ?? JSON.stringify(rule.arguments), value => {
            pendingArguments.set(rule.id, value);
          })),
        labeledRow(timeoutLabel, "0.1–300",
          input(timeoutLabel, String(rule.timeoutSeconds), value => { rule.timeoutSeconds = Number(value); })),
        labeledRow("", "", button(vi ? "Xóa quy tắc" : "Delete rule", () => {
          pendingArguments.delete(rule.id);
          hooks.events.splice(index, 1);
          draw();
        })),
      ]));
    }
    add.disabled = hooks.events.length >= 32;
  };
  const add = button(vi ? "Thêm quy tắc" : "Add rule", () => {
    hooks.events.push({ id: crypto.randomUUID(), enabled: true, event: "quota_low",
      provider: null, threshold: null, executable: "", arguments: [], timeoutSeconds: 10 });
    draw();
  });
  const save = button(vi ? "Lưu quy tắc" : "Save rules", () => {
    try {
      for (const rule of hooks.events) {
        if (rule.threshold !== null && !Number.isFinite(rule.threshold)) {
          status.textContent = vi ? "Ngưỡng đã dùng phải là số." : "Usage threshold must be a number.";
          return;
        }
        const value = pendingArguments.get(rule.id);
        if (value === undefined) continue;
        const args: unknown = JSON.parse(value);
        if (!Array.isArray(args) || args.some(arg => typeof arg !== "string")) throw new Error();
        rule.arguments = args;
      }
    } catch {
      status.textContent = vi ? "Đối số phải là mảng JSON các chuỗi." : "Arguments must be a JSON array of strings.";
      return;
    }
    save.disabled = true;
    void invoke("save_hooks", { hooks }).then(() => {
      status.textContent = vi ? "Đã lưu quy tắc hook." : "Hook rules saved.";
    }).catch(error => { status.textContent = String(error); })
      .finally(() => { save.disabled = false; });
  });
  actions.append(add, save);
  draw();
  const masterLabel = vi ? "Bật hooks" : "Enable hooks";
  const master = switchToggle(hooks.enabled, value => { hooks.enabled = value; });
  master.setAttribute("aria-label", masterLabel);
  return page(paneHeader("Hooks", vi ? "Chạy lệnh cục bộ khi hạn mức hoặc trạng thái thay đổi."
    : "Run local commands when quota or provider status changes."),
    card(null, [labeledRow(masterLabel, vi ? "Tắt mặc định; không chạy qua shell." : "Off by default; commands do not run through a shell.", master)]),
    rules, actions, status);
}

async function agentConfigPane(agent: "omp" | "pi"): Promise<HTMLElement> {
  const vi = currentLang() === "vi";
  const config = await invoke<{ path: string; sessions: string; values: AgentValues }>(
    "get_agent_settings", { agent },
  );
  const changes: AgentValues = {};
  const status = el("div", "sw-card-footer-note");
  status.setAttribute("role", "status");
  const fields = (rows: [string, string, string?][]) => rows.map(([key, label, hint]) => {
    const value = config.values[key];
    const change = (next: string | boolean) => { changes[key] = next; };
    const control = key === "prewalkEnabled" || key === "hideThinkingBlock"
      ? switchToggle(value === true, change)
      : document.createElement("input");
    if (control.type !== "checkbox") {
      control.className = "settings-input settings-input-wide";
      control.value = typeof value === "string" ? value : "";
      control.maxLength = 4096;
      control.addEventListener("input", () => change(control.value.trim()));
    }
    control.setAttribute("aria-label", label);
    return labeledRow(label, hint ?? "", control);
  });
  const save = document.createElement("button");
  save.type = "button";
  save.className = "sw-pill-btn";
  save.textContent = vi ? "Lưu cấu hình" : "Save Config";
  save.addEventListener("click", () => {
    const values = { ...changes };
    save.disabled = true;
    void invoke("save_agent_settings", { agent, values }).then(() => {
      for (const [key, value] of Object.entries(values)) {
        if (changes[key] === value) delete changes[key];
      }
      status.textContent = vi ? "Đã lưu cấu hình." : "Configuration saved.";
    }).catch(error => { status.textContent = String(error); })
      .finally(() => { save.disabled = false; });
  });
  const groups = agent === "omp" ? [
    card(vi ? "Vai trò mô hình" : "Model Roles", fields([
      ["default", vi ? "Mặc định" : "Default", "provider/model"],
      ["plan", "Plan"], ["slow", "Slow"], ["smol", "Smol"], ["task", "Task"], ["advisor", "Advisor"],
    ])),
    card(vi ? "Tự động hóa" : "Automation", fields([
      ["prewalkEnabled", vi ? "Bật Prewalk" : "Enable Prewalk"],
      ["prewalkTarget", vi ? "Đích Prewalk" : "Prewalk target"],
    ])),
  ] : [
    card(vi ? "Mô hình mặc định" : "Default Model Configuration", fields([
      ["defaultProvider", vi ? "Nhà cung cấp mặc định" : "Default provider"],
      ["defaultModel", vi ? "Mô hình mặc định" : "Default model"],
    ])),
    card(vi ? "Tùy chọn suy luận" : "Thinking & Reasoning", fields([
      ["defaultThinkingLevel", vi ? "Mức suy luận" : "Thinking level"],
      ["hideThinkingBlock", vi ? "Ẩn khối suy luận trong TUI" : "Hide Thinking Blocks in TUI"],
    ])),
    card(vi ? "Hiển thị" : "Display", fields([
      ["theme", vi ? "Giao diện" : "Theme"],
      ["lastChangelogVersion", vi ? "Phiên bản changelog" : "Changelog version"],
    ])),
  ];
  return page(
    paneHeader(agent === "omp" ? "Oh My Pi (omp)" : "Pi Agent (pi)",
      vi ? "Trợ lý lập trình AI đa nhà cung cấp" : "Multi-provider AI Coding Assistant"),
    ...groups,
    card(vi ? "Đường dẫn & bảo mật cục bộ" : "Paths & Privacy", [
      labeledRow(vi ? "Tệp cài đặt" : "Settings file", config.path, el("span", "")),
      labeledRow(vi ? "Thư mục phiên" : "Sessions directory", config.sessions, el("span", "")),
      labeledRow(vi ? "Cấu hình chỉ lưu cục bộ" : "Configuration is stored locally", "", save),
    ]), status,
  );
}

async function aiCodingPane(onSaved: () => void, setRoster: (roster: Element | null) => void): Promise<HTMLElement> {
  const wrap = el("div", "settings-ai-coding");
  const nav = el("div", "ccp-seg");
  const detail = el("div", "settings-ai-coding-detail");
  const choices = [
    ["profiles", "Claude Code / Codex"], ["omp", "Oh My Pi"], ["pi", "Pi Agent"],
  ] as const;
  let request = 0;
  const open = async (id: (typeof choices)[number][0]) => {
    const seq = ++request;
    for (const button of nav.querySelectorAll("button")) {
      const active = button.dataset.agent === id;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
    detail.replaceChildren(el("div", "loading", "…"));
    setRoster(null);
    try {
      const pane = await (id === "profiles" ? claudeCodePane(onSaved) : agentConfigPane(id));
      if (seq !== request) return;
      detail.replaceChildren(pane);
      if (wrap.isConnected) setRoster(pane.querySelector(".pp-sidebar"));
    } catch (error) {
      if (seq === request) detail.replaceChildren(el("div", "empty", `${t("loadError")}: ${error}`));
    }
  };
  for (const [id, label] of choices) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ccp-seg-btn";
    button.textContent = label;
    button.dataset.agent = id;
    button.addEventListener("click", () => { void open(id); });
    nav.append(button);
  }
  wrap.append(nav, detail);
  await open("profiles");
  return wrap;
}

/** One per-provider budget field — same blank/invalid/<=0 → "off"
 * round-trip as the combined `budgetInput` above, factored so the three
 * Claude/Codex/Grok rows share one validation path. */
function providerBudgetInput(provider: UsageSourceId): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  input.min = "0";
  input.step = "1";
  input.className = "sw-input-num";
  input.placeholder = t("settingsMonthlyBudgetPlaceholder");
  const current = getProviderBudgetUsd(provider);
  input.value = current != null ? String(current) : "";
  input.addEventListener("change", () => {
    const raw = input.value.trim();
    setProviderBudgetUsd(provider, raw === "" ? null : Number(raw));
    const normalized = getProviderBudgetUsd(provider);
    input.value = normalized != null ? String(normalized) : "";
  });
  return input;
}

// --- Panes ----------------------------------------------------------------

/** Invoke with a short timeout so a hung Tauri command never blanks Settings. */
async function invokeTimeout<T>(cmd: string, args: Record<string, unknown> = {}, ms = 1200): Promise<T | null> {
  try {
    return await Promise.race([
      invoke<T>(cmd, args),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
    ]);
  } catch {
    return null;
  }
}

async function generalPane(onRefreshMain: () => void): Promise<HTMLElement> {
  const vi = currentLang() === "vi";

  // Language
  const langSelect = document.createElement("select");
  langSelect.className = "sw-select";
  // Theo hệ thống + 8 ngôn ngữ, đồng bộ SettingsStore.Language bên macOS.
  const langKeys: Record<string, string> = {
    vi: "language.vietnamese", en: "language.english", zh: "language.chinese",
    ja: "language.japanese", ko: "language.korean", es: "language.spanish",
    de: "language.german", fr: "language.french",
  };
  for (const val of ["", ...SUPPORTED_LANGS] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = val === "" ? t("language.system") : t(langKeys[val]);
    langSelect.append(o);
  }
  langSelect.value = langPreference();
  langSelect.addEventListener("change", () => {
    setLang(langSelect.value as LangPreference);
    void invoke("localize_live_quota_menu", { vietnamese: currentLang() === "vi" }).catch(() => {});
    void mountSettingsWindow(onRefreshMain);
  });

  // Appearance — light | dark | auto
  const appearanceSelect = document.createElement("select");
  appearanceSelect.className = "sw-select";
  for (const [val, labelKey] of [
    ["light", "settingsAppearanceLight"],
    ["dark", "settingsAppearanceDark"],
    ["auto", "settingsAppearanceAuto"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = t(labelKey);
    appearanceSelect.append(o);
  }
  appearanceSelect.value = getAppearance();
  appearanceSelect.addEventListener("change", () => {
    setAppearance(appearanceSelect.value as Appearance);
  });

  const currency = document.createElement("select");
  currency.className = "sw-select";
  currency.setAttribute("aria-label", vi ? "Tiền tệ" : "Currency");
  currency.add(new Option(vi ? "Theo hệ thống" : "System default", "auto"));
  for (const code of Object.keys(currencies)) currency.add(new Option(code, code));
  currency.value = currencyPreference();
  currency.addEventListener("change", () => {
    localStorage.setItem(CURRENCY_KEY, currency.value);
    void emit(CURRENCY_EVENT).catch(() => {});
    void refreshCurrencyRates(() => invoke("display_currency_rates")).then(updated => {
      if (updated) return emit(CURRENCY_EVENT);
    }).catch(() => {});
  });

  // Autostart — never block first paint if plugin is slow/unavailable.
  const autostartOn = (await invokeTimeout<boolean>("get_autostart")) ?? false;
  const autostart = switchToggle(
    autostartOn,
    (v) => { void invoke("set_autostart", { enabled: v }).catch(() => {}); },
  );
  const burnDown = switchToggle(
    (await invokeTimeout<boolean>("get_burn_down_open")) ?? false,
    (open) => { void invoke("set_burn_down_open", { open }).catch(() => {}); },
  );

  // Menu bar % (folded from Display pane)
  const showPct = switchToggle(isShowTrayPercentEnabled(), setShowTrayPercentEnabled);

  // Refresh frequency picker
  const freq = document.createElement("select");
  freq.className = "sw-select";
  const current = getPollSeconds();
  for (const opt of REFRESH_OPTIONS) {
    const o = document.createElement("option");
    o.value = String(opt.value);
    o.textContent = vi ? opt.vi : opt.en;
    freq.append(o);
  }
  const known = REFRESH_OPTIONS.map((o) => o.value);
  freq.value = String(known.includes(current) ? current : 120);
  freq.addEventListener("change", () => setPollSeconds(Number(freq.value)));

  const refreshOnOpen = switchToggle(isRefreshOnOpenEnabled(), setRefreshOnOpenEnabledPublic);
  const statusChecks = switchToggle(isStatusChecksEnabled(), setStatusChecksEnabled);
  const sessionNotify = switchToggle(isSessionNotifyEnabled(), setSessionNotifyEnabled);
  const quotaWarn = switchToggle(isQuotaWarnEnabled(), (v) => {
    setQuotaWarnEnabled(v);
    void mountSettingsWindow(onRefreshMain);
  });
  const weeklyDigest = switchToggle(isWeeklyDigestEnabled(), setWeeklyDigestEnabled);

  const system = card(t("settingsSectionSystem"), [
    labeledRow(t("settingsLanguage"), t("settingsLanguageSub"), langSelect),
    labeledRow(vi ? "Tiền tệ" : "Currency",
      vi ? "Đơn vị hiển thị chi phí ước tính." : "Display currency for estimated costs.", currency),
    labeledRow(t("settingsAppearance"), t("settingsAppearanceSub"), appearanceSelect),
    navigator.userAgent.includes("Windows")
      ? labeledRow(vi ? "Chỉ báo quota trên khay" : "Tray quota indicator",
        vi ? "Hiện thanh hạn mức và trạng thái trên biểu tượng BirdNion."
          : "Show the quota bar and status on the BirdNion icon.", showPct)
      : labeledRow(t("settingsShowTrayPercent"), t("settingsShowTrayPercentSub"), showPct),
    ...(navigator.userAgent.includes("Windows") ? [
      labeledRow(vi ? "Quota trên khay" : "Tray quota",
        vi ? "Chọn quota để theo dõi trên biểu tượng Windows." : "Choose the quota shown by the Windows tray icon.",
        windowsTrayMetricControl(vi)),
    ] : []),
    labeledRow(t("settingsLaunchAtLogin"), t("settingsLaunchAtLoginSub"), autostart),
    labeledRow(vi ? "Cửa sổ Live Quota" : "Live Quota window",
      vi ? "Theo dõi tiến độ dùng hạn mức trong cửa sổ luôn nổi." : "Track quota pace in an always-on-top mini window.", burnDown),
  ], t("settingsDisplayFooter"));

  // Monthly budget (USD) — local UI preference (localStorage, mirrors macOS
  // @AppStorage), NOT settings.json. >=0 accepted at the input level; the
  // helper itself treats blank/invalid/<=0 as "off" and clears the key.
  const budgetInput = document.createElement("input");
  budgetInput.type = "number";
  budgetInput.min = "0";
  budgetInput.step = "1";
  budgetInput.className = "sw-input-num";
  budgetInput.placeholder = t("settingsMonthlyBudgetPlaceholder");
  const currentBudget = getMonthlyBudgetUsd();
  budgetInput.value = currentBudget != null ? String(currentBudget) : "";
  budgetInput.addEventListener("change", () => {
    const raw = budgetInput.value.trim();
    setMonthlyBudgetUsd(raw === "" ? null : Number(raw));
    // Reflect the normalized value back — blank/invalid/<=0 clears to "".
    const normalized = getMonthlyBudgetUsd();
    budgetInput.value = normalized != null ? String(normalized) : "";
  });

  // Kỳ ngân sách (tuần/tháng) — macOS parity; mặc định tuần.
  const periodPicker = el("div", "sw-segment");
  const paintPeriod = () => {
    periodPicker.textContent = "";
    const options: { id: BudgetPeriod; label: string }[] = [
      { id: "week", label: t("budgetPeriodWeek") },
      { id: "month", label: t("budgetPeriodMonth") },
    ];
    for (const option of options) {
      const button = el("button",
        `sw-segment-btn${budgetPeriod() === option.id ? " is-active" : ""}`,
        option.label.toUpperCase());
      button.addEventListener("click", () => { setBudgetPeriod(option.id); paintPeriod(); });
      periodPicker.append(button);
    }
  };
  paintPeriod();

  const usageRows = [
    labeledRow(t("settingsRefreshFrequency"), t("settingsRefreshFrequencySub"), freq),
    labeledRow(t("settingsRefreshOnOpen"), t("settingsRefreshOnOpenSub"), refreshOnOpen),
    labeledRow(t("budgetPeriod"), "", periodPicker),
    labeledRow(t("settingsMonthlyBudget"), t("settingsMonthlyBudgetSub"), budgetInput),
  ];
  const usage = card(
    t("settingsSectionUsage"),
    usageRows,
    isManualRefresh() ? t("settingsGlobalPollingManualHint") : undefined,
  );

  // Per-source budgets (USD) — independent of the combined budget above,
  // same localStorage-only/"off" normalization, one input per source
  // (`providerBudgetInput` shares one validation path across all six).
  const providerBudgetTitleKeys: Record<UsageSourceId, string> = {
    claude: "settingsClaudeBudget", codex: "settingsCodexBudget", grok: "settingsGrokBudget",
    omp: "settingsOMPBudget", pi: "settingsPiBudget", kiro: "settingsKiroBudget",
  };
  const providerBudgetRows = (["claude", "codex", "grok", "omp", "pi", "kiro"] as UsageSourceId[]).map(
    (provider) => labeledRow(t(providerBudgetTitleKeys[provider]) || provider, "", providerBudgetInput(provider)),
  );
  const perProviderBudget = card(
    t("budgetPerProviderTitle"),
    providerBudgetRows,
    t("settingsPerProviderBudgetSub"),
  );

  const autoRows = [
    labeledRow(t("settingsStatusChecks"), t("settingsStatusChecksSub"), statusChecks),
    labeledRow(t("settingsSessionNotify"), t("settingsSessionNotifySub"), sessionNotify),
    labeledRow(t("settingsQuotaWarn"), t("settingsQuotaWarnSub"), quotaWarn),
    labeledRow(t("settingsWeeklyDigest"), t("settingsWeeklyDigestSub"), weeklyDigest),
  ];
  if (isQuotaWarnEnabled()) {
    const l1 = document.createElement("input");
    l1.type = "number";
    l1.min = "5";
    l1.max = "95";
    l1.step = "5";
    l1.className = "sw-input-num";
    l1.value = String(getQuotaWarnL1());
    l1.addEventListener("change", () => setQuotaWarnL1(Number(l1.value) || 50));
    const l2 = document.createElement("input");
    l2.type = "number";
    l2.min = "1";
    l2.max = "90";
    l2.step = "5";
    l2.className = "sw-input-num";
    l2.value = String(getQuotaWarnL2());
    l2.addEventListener("change", () => setQuotaWarnL2(Number(l2.value) || 20));
    autoRows.push(
      labeledRow(t("settingsWarnThreshold"), t("settingsWarnThresholdSub"), l1),
      labeledRow(t("settingsCriticalThreshold"), t("settingsCriticalThresholdSub"), l2),
    );
  }
  const automation = card(t("settingsSectionAutomation"), autoRows);

  const shortcutNote = el("div", "sw-shortcut-pill",
    vi ? "Ctrl+, (trong cửa sổ chính)" : "Ctrl+, (in main window)");
  const shortcut = card(t("settingsSectionShortcut"), [
    ...(navigator.userAgent.includes("Windows") ? [labeledRow(
      vi ? "Mở nhanh bảng quota" : "Open quota popover",
      vi ? "Phím tắt toàn hệ thống. Bấm để đổi." : "System-wide shortcut. Click to change.",
      windowsShortcutControl(vi),
    )] : []),
    labeledRow(t("settingsHotkey"), t("settingsHotkeySub"), shortcutNote),
  ]);

  const quitGroup = el("div", "sw-group");
  const quitCard = el("div", "sw-card sw-card-quit");
  const quitBtn = el("button", "sw-quit-btn", t("footerQuit"));
  quitBtn.addEventListener("click", () => {
    void invoke("quit_app").catch(() => { window.close(); });
  });
  quitCard.append(quitBtn);
  quitGroup.append(quitCard);

  const refreshNow = el("button", "sw-pill-btn", t("settingsRefreshNow"));
  refreshNow.addEventListener("click", onRefreshMain);
  const refreshCard = card(null, [
    labeledRow(t("settingsRefreshNow"), t("settingsRefreshFrequencySub"), refreshNow),
  ]);

  return page(
    paneHeader(t("settingsTabGeneral"), t("settingsGeneralSubtitle")),
    system, usage, perProviderBudget, automation, shortcut, refreshCard, quitGroup,
  );
}

async function advancedPane(): Promise<HTMLElement> {
  const hide = switchToggle(isHidePersonalInfo(), setHidePersonalInfo);
  const storage = switchToggle(isProviderStorageEnabled(), setProviderStorageEnabledPublic);
  return page(
    paneHeader(t("settingsTabAdvanced"), t("settingsAdvancedSubtitle")),
    card(t("settingsSectionPrivacy"), [
      labeledRow(t("settingsHidePersonal"), t("settingsHidePersonalSub"), hide),
    ]),
    card(t("settingsSectionDeveloper"), [
      labeledRow(t("settingsProviderStorage"), t("settingsProviderStorageSub"), storage),
    ], t("settingsDeveloperFooter")),
  );
}

// --- Root -----------------------------------------------------------------

export function settingsWindowRoot(onProvidersSaved: () => void): HTMLElement {
  const root = el("div", "settings-window");
  let active = normalizeTab(localStorage.getItem(TAB_KEY));
  let searchQuery = "";
  /** Providers with a non-empty API key (macOS SettingsSidebar.providersWithKey). */
  let providersWithKey = 0;
  /** Active AI agents, max 2: Codex active + any Claude Code on/synced. */
  let activeAgentCount = 0;
  let badgeSeq = 0;

  const sidebar = el("aside", "sw-sidebar");
  const nav = el("nav", "sw-sidebar-nav");
  const content = el("div", "sw-content");
  content.append(el("div", "loading", "…"));

  // One top search: filters nav titles + Providers/AI Coding rosters.
  const searchWrap = el("div", "sw-sidebar-search");
  searchWrap.append(el("span", "sw-sidebar-search-icon", "⌕"));
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "sw-sidebar-search-input";
  searchInput.placeholder = t("settingsSidebarSearch");
  searchInput.value = searchQuery;
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    (window as { __birdnionSidebarSearch?: string }).__birdnionSidebarSearch = searchQuery;
    renderNav();
    window.dispatchEvent(
      new CustomEvent("birdnion-sidebar-search", { detail: searchQuery }),
    );
  });
  searchWrap.append(searchInput);
  (window as { __birdnionSidebarSearch?: string }).__birdnionSidebarSearch = searchQuery;

  const footer = el("button", "sw-sidebar-footer");
  footer.setAttribute("type", "button");
  let installedVersion = "";
  let updateInfo: { version: string; url: string } | null = null;
  const paintFooter = () => {
    footer.replaceChildren();
    footer.classList.toggle("update-available", !!updateInfo);
    if (updateInfo) {
      footer.append(el("span", "sw-sidebar-footer-update",
        `${t("settingsUpdateAvailable")} ${updateInfo.version}`));
      footer.append(el("span", "sw-sidebar-footer-action", t("aboutUpdateNow")));
      footer.title = t("aboutUpdateNow");
    } else {
      footer.textContent = installedVersion ? `BirdNion ${installedVersion}` : "BirdNion";
      footer.removeAttribute("title");
    }
  };
  footer.addEventListener("click", () => {
    if (!updateInfo) return;
    // Linux: open release page then quit so the package can be replaced.
    void openUrl(updateInfo.url)
      .catch(() => {})
      .finally(() => {
        void invoke("quit_app").catch(() => { window.close(); });
      });
  });
  paintFooter();
  void getVersion().then(async (v) => {
    installedVersion = v ?? "";
    paintFooter();
    try {
      const info = await invokeTimeout<{ version: string; url: string } | null>(
        "check_update",
        { channel: "stable", currentVersion: installedVersion || "0" },
        8000,
      );
      if (info?.version && info?.url) {
        updateInfo = info;
        paintFooter();
      }
    } catch {
      // Keep version label; About pane still exposes manual check.
    }
  }).catch(() => {});

  // Contextual roster slot below the nav (macOS c993e80a): Providers /
  // AI Coding embed their list here; the content column keeps only the detail.
  const extra = el("div", "sw-sidebar-extra");

  type SettingsSnap = {
    providers?: Array<{ id: string; apiKey?: string | null }>;
    claudeCodeProfiles?: Array<{ id: string }>;
  };

  /** macOS SettingsSidebar.refreshBadges — async, then re-paint nav pills. */
  const refreshBadges = async () => {
    const seq = ++badgeSeq;
    const settings = await invokeTimeout<SettingsSnap>("get_settings", {}, 2000);
    if (seq !== badgeSeq) return;

    const providers = settings?.providers ?? [];
    providersWithKey = providers.filter((p) => !!(p.apiKey ?? "").trim()).length;

    let agents = 0;
    const codexActive = await invokeTimeout<string | null>("codex_active_id", {}, 1500);
    if (seq !== badgeSeq) return;
    if (codexActive) agents += 1;

    let claudeOn = false;
    // Prefer state commands already on the wire — stop at first "on".
    // Only Claude Code-capable backends with a key (macOS isFullyConfigured gate).
    for (const p of providers) {
      if (!isClaudeCodeSupported(p.id) || !(p.apiKey ?? "").trim()) continue;
      const st = await invokeTimeout<{ state: string }>(
        "claude_code_state",
        { providerId: p.id },
        800,
      );
      if (seq !== badgeSeq) return;
      if (st?.state === "on") {
        claudeOn = true;
        break;
      }
    }
    if (!claudeOn) {
      for (const p of settings?.claudeCodeProfiles ?? []) {
        const st = await invokeTimeout<{ state: string }>(
          "claude_code_profile_state",
          { profileId: p.id },
          800,
        );
        if (seq !== badgeSeq) return;
        if (st?.state === "on") {
          claudeOn = true;
          break;
        }
      }
    }
    if (claudeOn) agents += 1;
    activeAgentCount = agents;
    renderNav();
  };

  let paneSeq = 0;
  const renderPane = async () => {
    const seq = ++paneSeq;
    content.textContent = "";
    content.append(el("div", "loading", "…"));
    let pane: HTMLElement;
    try {
      switch (active) {
        case "general":
        case "display":
          pane = await generalPane(onProvidersSaved);
          break;
        case "providers":
          pane = await providersPane(onProvidersSaved);
          break;
        case "agents":
          pane = await agentsPane();
          break;
        case "claudeCode":
          pane = await aiCodingPane(onProvidersSaved, roster => {
            if (seq !== paneSeq) return;
            extra.replaceChildren(...(roster ? [roster] : []));
            extra.classList.toggle("visible", roster !== null);
          });
          break;
        case "insights":
          pane = await insightsPane();
          break;
        case "hooks":
          pane = await hooksPane();
          break;
        case "advanced":
        case "debug":
          pane = await advancedPane();
          break;
        case "about":
          pane = await aboutSection();
          break;
        default:
          pane = el("div", "empty", "—");
      }
    } catch (err) {
      pane = el("div", "empty", `${t("loadError")}: ${err}`);
    }
    if (seq !== paneSeq) return;
    extra.textContent = "";
    extra.classList.remove("visible");
    // Moving the node keeps the pane's listeners + closure refs intact, so
    // its internal re-renders keep targeting the same (now embedded) element.
    const roster = pane.querySelector(".pp-sidebar");
    if (roster && (active === "providers" || active === "claudeCode")) {
      extra.append(roster);
      extra.classList.add("visible");
    }
    content.textContent = "";
    content.append(pane);
    // Re-count badges after pane work (activate/deactivate may have changed).
    void refreshBadges();
  };

  const setActive = (id: SettingsTabId) => {
    active = normalizeTab(id);
    localStorage.setItem(TAB_KEY, active);
    renderNav();
    void renderPane();
  };

  const badgeText = (id: SettingsTabId): string | null => {
    if (id === "providers") return providersWithKey > 0 ? String(providersWithKey) : null;
    if (id === "claudeCode") return activeAgentCount > 0 ? `${activeAgentCount} ON` : null;
    return null;
  };

  const renderNav = () => {
    nav.textContent = "";
    const q = searchQuery.trim().toLowerCase();
    const items = NAV.filter((item) => {
      if (!q) return true;
      return t(item.titleKey).toLowerCase().includes(q);
    });
    for (const item of items) {
      const btn = el("button", `sw-nav-row${active === item.id ? " active" : ""}`);
      btn.dataset.tab = item.id;
      btn.title = t(item.titleKey);
      btn.setAttribute("aria-label", t(item.titleKey));
      const tile = el("span", "sw-nav-icon-tile");
      tile.style.background = item.iconBg;
      tile.append(settingsIcon(item.icon, "sw-tab-icon"));
      btn.append(tile);
      btn.append(el("span", "sw-nav-label", t(item.titleKey)));
      const badge = badgeText(item.id);
      if (badge) btn.append(el("span", "sw-nav-badge", badge));
      btn.addEventListener("click", () => setActive(item.id));
      nav.append(btn);
    }
  };

  sidebar.append(searchWrap, nav, extra, footer);
  root.append(sidebar, content);
  renderNav();
  void refreshBadges();
  void renderPane();
  return root;
}

/** Guard: mountSettingsWindow used to re-bind listeners every call → remount storm. */
let settingsMounted = false;
let settingsRemount: (() => void) | null = null;

/** Full-document mount for the settings webview. */
export async function mountSettingsWindow(onProvidersSaved: () => void = () => {}) {
  window.__BIRDNION_MODE__ = "settings";
  document.body.classList.add("settings-body-root");
  const app = document.querySelector("#app");
  if (!app) return;

  const remount = () => {
    app.className = "settings-root-container";
    app.textContent = "";
    app.append(settingsWindowRoot(onProvidersSaved));
  };
  settingsRemount = remount;
  remount();

  if (settingsMounted) return;
  settingsMounted = true;

  const goSection = (sec: string) => {
    if (!sec) return;
    const normalized = normalizeTab(sec);
    localStorage.setItem(TAB_KEY, normalized);
    settingsRemount?.();
  };
  window.addEventListener("birdnion-settings-section", ((ev: CustomEvent<string>) => {
    if (ev.detail) goSection(ev.detail);
  }) as EventListener);
  try {
    const { listen } = await import("@tauri-apps/api/event");
    await listen<string>("open-settings-section", (ev) => {
      if (ev.payload) goSection(ev.payload);
    });
  } catch { /* browser mock */ }
}
