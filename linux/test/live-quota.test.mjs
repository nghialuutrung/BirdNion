import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/live-quota.ts", import.meta.url), "utf8");
const mod = await import("data:text/javascript;base64," + Buffer.from(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString("base64"));
const { quotaRows, quotaTooltip, selectQuota, countdown } = mod;
const now = 2_000_000_000;
const row = (id, pct, label = "5h", resetsAt = now + 3661) => ({
  id, displayName: id, lastUpdated: now - 120,
  windows: [{ label, remainingPct: pct, resetsAt }],
});

test("default tray prefers live quota; pinned can show stale or missing", () => {
  const rows = quotaRows({
    statuses: [row("Claude", 80), row("Codex", 8), row("Grok", 30, "Weekly"), row("Expired", 2, "5h", now - 1)],
    stale: ["Codex"],
  }, now);
  assert.equal(selectQuota(rows, { mode: "lowest" })[0].status.id, "Grok");
  assert.equal(selectQuota(rows, { mode: "pinned", provider: "Codex", window: "5h" })[0].stale, true);
  assert.deepEqual(selectQuota(rows, { mode: "pinned", provider: "Codex", window: "Weekly" }), []);
  assert.deepEqual(selectQuota(rows, { mode: "rotate" }).map(r => r.status.id), ["Grok", "Claude", "Expired", "Codex"]);
});

test("Windows tooltip includes the lowest windows and bounds UTF-16 length", () => {
  const statuses = Array.from({ length: 15 }, (_, i) => row("😀 Provider with a long name " + i, i + 1));
  statuses[0].displayName = "First";
  const tip = quotaTooltip(quotaRows({ statuses, stale: [statuses[0].id] }, now), now, false);
  assert.ok(tip.length <= 63);
  assert.match(tip, /^First 1% 5h · 1:01:01 · 2m · Stale/);
  assert.equal(countdown(now - 1, now), "0:00:00");
  assert.equal(countdown(undefined, now), "—");
  const decimal = quotaRows({ statuses: [row("Codex", 8.25)], stale: [] }, now);
  assert.match(quotaTooltip(decimal, now, false), /^Codex 8\.25%/);
});
