import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow, monitorFromPoint, PhysicalPosition } from "@tauri-apps/api/window";
import { currentLang } from "./i18n";
import { countdown, quotaRows, QUOTA_REQUEST, QUOTA_SNAPSHOT, type QuotaSnapshot } from "./live-quota";
import { initTheme } from "./theme";
import { windowLabelText } from "./window-label";
import "./styles.css";

initTheme();

const root = document.querySelector<HTMLElement>("#burn-down")!;
const vi = currentLang() === "vi";
const appWindow = getCurrentWindow();
const key = "birdnion.liveQuota.";
const header = document.createElement("header");
header.className = "live-quota-header";
const heading = document.createElement("h1");
heading.textContent = "Live Quota";
heading.addEventListener("mousedown", event => {
  if (event.button === 0) void appWindow.startDragging().catch(() => {});
});
const controls = document.createElement("div");
controls.className = "live-quota-controls";
function toggle(label: string, checked: boolean, onChange: (checked: boolean) => void) {
  const node = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.onchange = () => onChange(box.checked);
  node.append(box, label);
  controls.append(node);
}
let compact = localStorage.getItem(key + "compact") !== "false";
function pin(on: boolean) { void appWindow.setAlwaysOnTop(on).catch(() => {}); }
const pinned = localStorage.getItem(key + "pinned") !== "false";
pin(pinned);
toggle(vi ? "Luôn nổi" : "Always on top", pinned, on => {
  localStorage.setItem(key + "pinned", String(on));
  pin(on);
});
toggle(vi ? "Thu gọn" : "Compact", compact, on => {
  compact = on;
  localStorage.setItem(key + "compact", String(on));
  paint();
});
header.append(heading, controls);
const tiles = document.createElement("div");
tiles.className = "burn-tiles";
root.append(header, tiles);
let snapshot: QuotaSnapshot | undefined;

function paint(now = Date.now() / 1000) {
  const rows = snapshot ? quotaRows(snapshot, now).slice(0, compact ? 4 : undefined) : [];
  tiles.replaceChildren();
  for (const { status: provider, window: win, stale } of rows) {
    const used = Math.max(0, Math.min(win.usedPct, 100));
    const expected = win.resetsAt && win.windowSeconds && win.windowSeconds > 0
      ? 100 * Math.max(0, Math.min(1, 1 - (win.resetsAt - now) / win.windowSeconds)) : undefined;
    const tile = document.createElement("section");
    tile.className = "burn-tile";
    const title = document.createElement("div");
    title.className = "burn-tile-title";
    const name = document.createElement("strong");
    name.textContent = `${provider.displayName} · ${windowLabelText(win.label)}`;
    const remaining = document.createElement("span");
    remaining.textContent = `${win.remainingPct}% ${vi ? "còn" : "left"}`;
    title.append(name, remaining);
    const track = document.createElement("div");
    track.className = "burn-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", name.textContent);
    track.setAttribute("aria-valuenow", String(used));
    const fill = document.createElement("div");
    fill.className = expected != null && used > expected ? "burn-fill burn-ahead" : "burn-fill";
    fill.style.width = `${used}%`;
    const pace = document.createElement("span");
    pace.className = "burn-pace";
    if (expected != null) pace.style.left = `${expected}%`;
    const caption = document.createElement("small");
    caption.textContent = `${vi ? "Reset" : "Resets"} ${countdown(win.resetsAt, now)}${stale ? (vi ? " · Dữ liệu cũ" : " · Stale") : ""}`;
    track.append(fill);
    if (expected != null) track.append(pace);
    tile.append(title, track, caption);
    if (!compact && expected != null) {
      const detail = document.createElement("small");
      detail.textContent = vi ? ` · Dự kiến đã dùng ${Math.round(expected)}%` : ` · ${Math.round(expected)}% expected by now`;
      tile.append(detail);
    }
    tiles.append(tile);
  }
  if (!rows.length) tiles.textContent = snapshot
    ? (vi ? "Chưa có dữ liệu quota." : "No quota data available.")
    : (vi ? "Đang lấy quota…" : "Waiting for quota…");
}

async function restorePosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(key + "position") ?? "null");
    if (saved && Number.isInteger(saved.x) && Number.isInteger(saved.y)
      && await monitorFromPoint(saved.x + 20, saved.y + 20)) {
      await appWindow.setPosition(new PhysicalPosition(saved.x, saved.y));
    }
  } catch { /* default to the window manager position */ }
  await appWindow.onMoved(({ payload: { x, y } }) => {
    localStorage.setItem(key + "position", JSON.stringify({ x, y }));
  });
}
void restorePosition().catch(() => {});
paint();
void listen<QuotaSnapshot>(QUOTA_SNAPSHOT, ({ payload }) => {
  snapshot = payload;
  paint();
}).then(() => emit(QUOTA_REQUEST)).catch(() => {});
window.setInterval(() => paint(), 1_000);
