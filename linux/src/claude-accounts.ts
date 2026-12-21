import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { currentLang } from "./i18n";

export const CLAUDE_ACCOUNT_CHANGED_EVENT = "birdnion-claude-account-changed";

type AccountState = {
  accounts: { id: string; label: string }[];
  activeId: string;
  allowResume: boolean;
  wrapperCommand: string | null;
};

function element(tag: string, className: string, text = ""): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function claudeAccountsCard(settings: boolean, onResize = () => {}): HTMLElement {
  const vi = currentLang() === "vi";
  const local = (english: string, vietnamese: string) => vi ? vietnamese : english;
  const card = element("section", settings ? "sw-card" : "card");
  card.append(element("div", "pp-account-row", local("Claude accounts", "Tài khoản Claude")));
  const rows = element("div", "pp-accounts");
  const message = element("div", "pp-accounts-status");
  message.setAttribute("role", "status");
  card.append(rows, message);
  let state: AccountState | undefined;
  let busy = false;

  const run = async (action: string, value = "") => {
    if (busy) return;
    busy = true;
    message.textContent = "";
    paint();
    try {
      const previous = state?.activeId;
      state = await invoke<AccountState>("claude_account_action", { action, value });
      if (action !== "list" && previous !== state.activeId) {
        await emit(CLAUDE_ACCOUNT_CHANGED_EVENT);
      }
    } catch (error) {
      message.textContent = String(error);
    } finally {
      busy = false;
      paint();
      onResize();
    }
  };

  const button = (label: string, click: () => void) => {
    const node = document.createElement("button");
    node.type = "button";
    node.className = "sw-pill-btn";
    node.textContent = label;
    node.disabled = busy;
    node.addEventListener("click", click);
    return node;
  };

  function paint() {
    rows.replaceChildren();
    if (!state) return;
    for (const account of state.accounts) {
      const row = element("div", "pp-account-row");
      const label = account.id === "system" ? local("Default Claude login", "Đăng nhập Claude mặc định") : account.label;
      const name = element("span", "pp-account-name", label);
      name.title = label;
      const actions = element("div", "pp-account-actions");
      if (account.id === state.activeId) {
        actions.append(element("span", "pp-account-badge", local("Active", "Đang dùng")));
      } else {
        actions.append(button(local("Switch", "Chuyển"), () => { void run("switch", account.id); }));
      }
      if (settings && account.id !== "system") {
        actions.append(button(local("Archive", "Lưu trữ"), () => {
          if (window.confirm(local(
            "Run claude auth logout with this account selected before archiving. Its session history stays available. Archive now?",
            "Hãy chọn tài khoản này và chạy claude auth logout trước khi lưu trữ. Lịch sử phiên vẫn được giữ. Lưu trữ ngay?",
          ))) void run("archive", account.id);
        }));
      }
      row.append(name, actions);
      rows.append(row);
    }
    if (!settings) return;
    const footer = element("div", "pp-account-footer");
    const name = document.createElement("input");
    name.className = "settings-input";
    name.placeholder = local("Profile name", "Tên hồ sơ");
    name.setAttribute("aria-label", name.placeholder);
    name.disabled = busy;
    const form = element("form", "pp-account-add");
    const add = button(local("Add profile", "Thêm hồ sơ"), () => {});
    add.type = "submit";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (name.value.trim()) void run("create", name.value);
    });
    form.append(name, add);
    footer.append(form);
    const resume = document.createElement("input");
    resume.type = "checkbox";
    resume.checked = state.allowResume;
    resume.disabled = busy;
    resume.addEventListener("change", () => { void run("resume", resume.checked ? "1" : "0"); });
    const optIn = element("label", "pp-account-add");
    optIn.append(resume, document.createTextNode(local(
      "Allow cross-account resume for claude -p only",
      "Cho phép tiếp tục phiên từ tài khoản khác, chỉ với claude -p",
    )));
    footer.append(optIn);
    footer.append(element("p", "pp-field-hint", local(
      "Profiles share local Claude session history. The opt-in applies only to --print with --resume or --continue through the shell integration.",
      "Các hồ sơ dùng chung lịch sử Claude cục bộ. Tùy chọn chỉ áp dụng cho --print đi kèm --resume hoặc --continue qua tích hợp shell.",
    )));
    if (state.wrapperCommand) {
      const command = document.createElement("input");
      command.className = "settings-input";
      command.readOnly = true;
      command.value = state.wrapperCommand;
      command.setAttribute("aria-label", local("Shell integration command", "Lệnh tích hợp shell"));
      command.addEventListener("focus", () => command.select());
      footer.append(command);
      footer.append(element("p", "pp-field-hint", local(
        "Run the command in your terminal (PowerShell on Windows; Bash or Zsh elsewhere). Select the profile above and run claude auth login. BirdNion quota follows managed profiles in Auto or OAuth mode.",
        "Chạy lệnh trong terminal (PowerShell trên Windows; Bash hoặc Zsh trên hệ khác). Chọn hồ sơ ở trên và chạy claude auth login. Quota BirdNion theo hồ sơ đã chọn ở chế độ Tự động hoặc OAuth.",
      )));
    } else {
      footer.append(button(local("Prepare shell integration", "Chuẩn bị tích hợp shell"), () => {
        void run("wrapper");
      }));
    }
    rows.append(footer);
  }

  if (settings) void listen(CLAUDE_ACCOUNT_CHANGED_EVENT, () => {
    if (card.isConnected) void run("list");
  }).then((unlisten) => {
    const observer = new MutationObserver(() => {
      if (!card.isConnected) {
        observer.disconnect();
        unlisten();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }).catch(() => {});
  void run("list");
  return card;
}
