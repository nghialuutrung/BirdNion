import type { ProviderStatus, QuotaWindow } from "./provider-tab";

export const QUOTA_SNAPSHOT = "birdnion-live-quota";
export const QUOTA_REQUEST = "birdnion-live-quota-request";
export const TRAY_METRIC_KEY = "birdnion.trayMetric";
export type TrayMetric = { mode: "lowest" | "pinned" | "rotate"; provider?: string; window?: string };
export type QuotaSnapshot = { statuses: ProviderStatus[]; stale: string[] };
export type QuotaRow = { status: ProviderStatus; window: QuotaWindow; stale: boolean };

export function quotaRows(snapshot: QuotaSnapshot, now: number): QuotaRow[] {
  return snapshot.statuses.flatMap(status => status.error || status.pending ? [] :
    status.windows.filter(window => Number.isFinite(window.remainingPct)).map(window => ({
      status, window,
      stale: snapshot.stale.includes(status.id) || (!!window.resetsAt && window.resetsAt <= now),
    })))
    .sort((a, b) => Number(a.stale) - Number(b.stale) || a.window.remainingPct - b.window.remainingPct);
}

export function selectQuota(rows: QuotaRow[], metric: TrayMetric): QuotaRow[] {
  const providers = rows.filter((row, i) => rows.findIndex(other => other.status.id === row.status.id) === i);
  if (metric.mode === "rotate") return providers;
  if (metric.mode === "pinned") {
    const pinned = rows.find(row => row.status.id === metric.provider &&
      (!metric.window || row.window.label === metric.window));
    return pinned ? [pinned] : [];
  }
  return providers.slice(0, 1);
}

export function countdown(reset: number | undefined, now: number): string {
  if (!reset) return "—";
  const left = Math.max(0, Math.ceil(reset - now));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(left / 3600)}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}`;
}

export function quotaTooltip(
  rows: QuotaRow[], now: number, vi: boolean, labelText: (label: string) => string = label => label,
): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const { status, window, stale } of [...rows].sort((a, b) => a.window.remainingPct - b.window.remainingPct)) {
    if (seen.has(status.id)) continue;
    seen.add(status.id);
    const age = Math.max(0, Math.floor((now - status.lastUpdated) / 60));
    const name = status.displayName.replace(/\s+/g, " ").slice(0, 18);
    const label = labelText(window.label).replace(/\s+/g, " ").slice(0, 12);
    const line = `${name} ${window.remainingPct}% ${label} · ${countdown(window.resetsAt, now)} · ${age}m${stale ? (vi ? " · Cũ" : " · Stale") : ""}`;
    // Tray-icon registers without NIM_SETVERSION; legacy Explorer tooltips
    // can display only 63 UTF-16 units even with the 128-slot API buffer.
    if ([...lines, line].join("\n").length > 63) break;
    lines.push(line);
  }
  return lines.join("\n") || (vi ? "BirdNion · Chưa có quota" : "BirdNion · Quota unavailable");
}

export function getTrayMetric(): TrayMetric {
  try {
    const v = JSON.parse(localStorage.getItem(TRAY_METRIC_KEY) ?? "null");
    if (v && ["lowest", "pinned", "rotate"].includes(v.mode)) return v;
  } catch { /* invalid preference */ }
  return { mode: "lowest" };
}

export function drawQuotaIcon(size: number, row?: QuotaRow): Promise<number[] | null> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);
  const unit = size / 16;
  const rect = (x: number, y: number, w: number, h: number, color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x * unit), Math.round(y * unit),
      Math.max(1, Math.round(w * unit)), Math.max(1, Math.round(h * unit)));
  };
  rect(0, 0, 16, 16, "#181b22");
  // Pixel-aligned BN wordmark.
  ["11001001", "10101101", "11001011", "10101001", "11001001"].forEach((line, y) => {
    [...line].forEach((pixel, x) => {
      if (pixel === "1") rect(1 + x, 2 + y * 1.5, 1, 1.5, "#ffffff");
    });
  });
  const pct = row?.window.remainingPct ?? 0;
  if (!row || row.stale) {
    rect(10, 3, 4, 2, "#fff");
    if (row) {
      rect(12, 5, 2, 3, "#fff");
      rect(10, 9, 2, 2, "#fff");
    }
  } else if (pct <= 20) {
    rect(11, 2, 2, 5, "#ff8d80");
    rect(11, 9, 2, 2, "#ff8d80");
  } else if (pct <= 40) {
    rect(10, 5, 4, 2, "#ffcd78");
  }
  rect(2, 12, 12, 2, "#616979");
  if (row && pct > 0) rect(2, 12, Math.max(1, Math.min(12, pct * 0.12)), 2,
    row.stale ? "#fff" : pct <= 20 ? "#ff8d80" : pct <= 40 ? "#ffcd78" : "#9fe3bc");
  return new Promise(resolve => canvas.toBlob(async blob => resolve(
    blob ? Array.from(new Uint8Array(await blob.arrayBuffer())) : null,
  ), "image/png"));
}
