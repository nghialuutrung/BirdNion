import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relativeWithoutExtension = (specifier.startsWith("./") || specifier.startsWith("../"))
      && !/[.]([cm]?js|ts|json)$/.test(specifier);
    return nextResolve(relativeWithoutExtension ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      return {
        format: "module",
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const values = new Map([["birdnion.lang", "en"]]);
globalThis.localStorage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
};
const { codexStripValue, createCodexAccountModel } = await import("../src/codex-account-model.ts");

const system = { id: "system", email: "me@example.test", isSystem: true };
const studio = { id: "a1", email: "studio@example.test", isSystem: false };

function setup({ accounts = [system, studio], cliId = null, fail = {}, ...extra } = {}) {
  const calls = [];
  let changed = 0;
  let state = { accounts, activeId: cliId ?? "system", cliId, quotaSnapshots: {}, ...extra };
  const step = async (name, next) => {
    calls.push(name);
    if (fail[name.split(" ")[0]]) throw fail[name.split(" ")[0]];
    state = { ...state, ...next };
    return state;
  };
  const model = createCodexAccountModel({
    list: () => step("list", {}),
    switchTo: (id) => step(`switch ${id}`, { cliId: id === "system" ? null : id, activeId: id }),
    add: () => step("add", { accounts: [...state.accounts, { id: "n1", email: "new@example.test", isSystem: false }], ...extra.added }),
    remove: (account) => step(`remove ${account.id}${account.isSystem ? " system" : ""}`,
      { accounts: state.accounts.filter((a) => a.id !== account.id) }),
    changed: async () => { changed += 1; },
    repaint() {},
  });
  return { model, calls, changes: () => changed };
}

test("strip shows the CLI's account, or a number when hidden or unknown", () => {
  const state = { accounts: [system, studio], activeId: "a1", cliId: "a1" };
  assert.equal(codexStripValue(state, false), "studio@example.test");
  assert.equal(codexStripValue(state, true), "Account 2");
  assert.equal(codexStripValue({ ...state, cliId: null }, false), "me@example.test");
  assert.equal(codexStripValue({ ...state, accounts: [studio], cliId: null }, false), "Account 1");
  assert.equal(codexStripValue(null, false), "Account 1");
});

test("rows show plan, last known quota and which account the CLI uses", async () => {
  const { model } = setup({ cliId: "a1", quotaSnapshots: { a1: { remainingPct: 0, plan: "Pro" } } });
  await model.reload();
  const [first, second] = model.entries;
  assert.deepEqual([first.isActive, first.isDefault, first.quotaRemaining, first.canRemove], [false, true, null, true]);
  assert.deepEqual([second.isActive, second.subtitle, second.quotaRemaining], [true, "Pro", 0]);
});

test("the only account cannot be removed when it is the CLI's own login", async () => {
  const { model } = setup({ accounts: [system] });
  await model.reload();
  assert.equal(model.entries[0].canRemove, false);
});

test("switching closes the menu only when it worked", async () => {
  const ok = setup();
  await ok.model.reload();
  assert.equal(await ok.model.switchTo("a1"), true);
  assert.equal(ok.model.entries[1].isActive, true);

  const failing = setup({ fail: { switch: "no login" } });
  await failing.model.reload();
  assert.equal(await failing.model.switchTo("a1"), false);
  assert.equal(failing.model.messageText, "no login");
  assert.equal(failing.model.busy, false);
});

test("adding waits for the browser and blocks other actions meanwhile", async () => {
  const { model, calls, changes } = setup();
  await model.reload();
  const pending = model.addAccount();
  assert.equal(model.adding, true);
  const [switched] = await Promise.all([model.switchTo("a1"), model.addAccount(), pending]);
  assert.equal(switched, false);
  assert.equal(model.adding, false);
  assert.equal(model.entries.length, 3);
  assert.deepEqual(calls, ["list", "add"]);
  assert.equal(changes(), 0, "the account in use did not change");
});

test("the first account ever added becomes the quota source", async () => {
  const { model, changes } = setup({ added: { activeId: "n1" } });
  await model.reload();
  await model.addAccount();
  assert.equal(changes(), 1);
});

test("a duplicate sign-in is explained in the app's language", async () => {
  const { model } = setup({ fail: { add: "duplicate-account" } });
  await model.addAccount();
  assert.equal(model.messageText, "This account is already in the list.");
  assert.equal(model.adding, false);
});

test("removing asks first and tells the CLI's own login apart", async () => {
  const { model, calls } = setup();
  await model.reload();
  model.askRemove("system");
  assert.equal(model.pendingRemovalId, "system");
  assert.match(model.removeConfirmText(model.entries[0]), /auth\.json/);
  assert.match(model.removeConfirmText(model.entries[1]), /studio@example\.test/);
  await model.remove("system");
  assert.equal(model.pendingRemovalId, null);
  assert.deepEqual(calls, ["list", "remove system system"]);
});
