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

const memory = () => {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
};
globalThis.localStorage = memory();
localStorage.setItem("birdnion.lang", "en");
const { claudeStripValue, createClaudeAccountModel } = await import("../src/claude-account-model.ts");

const account = (id, email, extra = {}) => ({
  id, label: "", loggedIn: !!email, email, orgName: null, subscriptionType: null, quotaRemaining: null, ...extra,
});

/** Fake backend. `logins` maps a poll number to the email that signs in. */
function setup({ accounts = [account("system", "me@example.test")], logins = {}, wrapperInstalled = true, fail = {} } = {}) {
  const calls = [];
  let polls = 0;
  let changed = 0;
  let state = {
    accounts, activeId: "system", allowResume: false, wrapperCommand: null,
    wrapperInstalled, backendName: null, createdId: null,
  };
  const without = (id) => state.accounts.filter((a) => a.id !== id);
  const storage = memory();
  const model = createClaudeAccountModel({
    async action(name, value = "") {
      calls.push(value ? `${name} ${value}` : name);
      if (fail[name]) throw fail[name];
      state = { ...state, createdId: null };
      if (name === "add") state = { ...state, accounts: [...state.accounts, account("new", null)], createdId: "new" };
      if (name === "switch") state = { ...state, activeId: value };
      if (name === "terminal") state = { ...state, wrapperInstalled: true };
      if (name === "discard" || name === "remove") {
        state = { ...state, accounts: without(value), activeId: state.activeId === value ? "system" : state.activeId };
      }
      if (name === "refresh" && value) {
        polls += 1;
        const email = logins[polls];
        if (email) state = { ...state, accounts: state.accounts.map((a) => a.id === value ? { ...a, loggedIn: true, email } : a) };
      }
      return state;
    },
    changed: async () => { changed += 1; },
    wait: async () => {},
    storage,
    repaint() {},
  });
  return { model, calls, storage, changes: () => changed, ids: () => state.accounts.map((a) => a.id) };
}

test("strip shows the email, or a number when personal info is hidden or unknown", () => {
  const state = {
    accounts: [account("system", null), account("a", "a@example.test"), account("b", null, { label: "Work" })],
    activeId: "a",
  };
  assert.equal(claudeStripValue(state, false), "a@example.test");
  assert.equal(claudeStripValue(state, true), "Account 2");
  assert.equal(claudeStripValue({ ...state, activeId: "system" }, false), "Account 1");
  assert.equal(claudeStripValue({ ...state, activeId: "b" }, false), "Work");
  assert.equal(claudeStripValue(null, false), "Account 1");
});

test("rows describe plan, organisation and signed-out accounts", async () => {
  const { model } = setup({
    accounts: [
      account("system", "me@example.test", { subscriptionType: "max", orgName: "Studio", quotaRemaining: 40 }),
      account("old", "old@example.test", { loggedIn: false, quotaRemaining: 90 }),
    ],
  });
  await model.reload();
  const [system, old] = model.entries;
  assert.deepEqual(
    [system.subtitle, system.isActive, system.isDefault, system.canRemove, system.quotaRemaining],
    ["Max · Studio", true, true, false, 40],
  );
  assert.deepEqual([old.subtitle, old.needsLogin, old.canRemove, old.quotaRemaining], ["Sign-in required", true, true, null]);
});

test("a new account is kept once it signs in", async () => {
  const { model, calls, ids, changes } = setup({ logins: { 3: "two@example.test" } });
  await model.reload();
  await model.addAccount();
  assert.deepEqual(calls, ["list", "add", "login new", "refresh new", "refresh new", "refresh new", "keep new"]);
  assert.deepEqual(ids(), ["system", "new"]);
  assert.equal(model.waiting, false);
  assert.equal(model.messageText, null);
  assert.equal(changes(), 0, "adding an account does not switch to it");
});

test("a new account that never signs in, or repeats a listed one, is discarded", async () => {
  const never = setup();
  await never.model.reload();
  await never.model.addAccount();
  assert.equal(never.calls.filter((c) => c === "refresh new").length, 100);
  assert.equal(never.calls.at(-1), "discard new");
  assert.equal(never.model.messageText, null);

  const repeated = setup({ logins: { 1: "ME@example.test" } });
  await repeated.model.reload();
  await repeated.model.addAccount();
  assert.deepEqual(repeated.ids(), ["system"]);
  assert.equal(repeated.model.messageText, "This account is already in the list.");
});

test("signing an existing account in again never removes it", async () => {
  const accounts = [account("system", "me@example.test"), account("old", null)];
  const timedOut = setup({ accounts });
  await timedOut.model.reload();
  await timedOut.model.startLogin("old");
  assert.deepEqual(timedOut.ids(), ["system", "old"]);

  const repeated = setup({ accounts, logins: { 1: "me@example.test" } });
  await repeated.model.reload();
  await repeated.model.startLogin("old");
  assert.deepEqual(repeated.ids(), ["system", "old"]);
  assert.equal(repeated.model.messageText, "This account is already in the list.");
  assert.ok(![...timedOut.calls, ...repeated.calls].some((c) => /^(discard|remove)/.test(c)));
});

test("cancelling stops the wait and discards only a new account", async () => {
  const { model, calls, ids } = setup();
  await model.reload();
  const adding = model.addAccount();
  while (!model.waiting) await Promise.resolve();
  assert.ok(!model.entries.some((entry) => entry.id === "new"), "the pending account is the waiting row");
  await model.cancelLogin();
  await adding;
  assert.equal(model.waiting, false);
  assert.deepEqual(ids(), ["system"]);
  assert.equal(calls.filter((c) => c === "discard new").length, 1);
});

test("switching asks once about the terminal, then closes the menu", async () => {
  const accounts = [account("system", "me@example.test"), account("two", "two@example.test")];
  const { model, changes, storage } = setup({ accounts, wrapperInstalled: false });
  await model.reload();
  assert.equal(await model.switchTo("two"), false);
  assert.equal(model.terminalPrompt, true);
  assert.equal(changes(), 1);
  model.dismissTerminalPrompt();
  assert.equal(await model.switchTo("system"), true);
  assert.equal(storage.getItem("birdnion.claudeTerminalPromptDismissed"), "true");

  const enabled = setup({ accounts, wrapperInstalled: false });
  await enabled.model.reload();
  await enabled.model.switchTo("two");
  await enabled.model.enableTerminal();
  assert.equal(enabled.model.terminalPrompt, false);
  assert.equal(await enabled.model.switchTo("system"), true);
});

test("a blocked PowerShell profile is explained and other errors are shown as they are", async () => {
  const blocked = setup({ wrapperInstalled: false, fail: { terminal: "execution-policy" } });
  await blocked.model.reload();
  await blocked.model.enableTerminal();
  assert.match(blocked.model.messageText, /Set-ExecutionPolicy -Scope CurrentUser RemoteSigned/);

  const failing = setup({ accounts: [account("system", "me@example.test"), account("two", "t@example.test")], fail: { remove: "Access is denied" } });
  await failing.model.reload();
  failing.model.askRemove("two");
  await failing.model.remove("two");
  assert.equal(failing.model.messageText, "Access is denied");
  assert.equal(failing.model.pendingRemovalId, null);
  assert.deepEqual(failing.ids(), ["system", "two"]);
});

test("removing the active account falls back and refreshes quota", async () => {
  const { model, changes } = setup({ accounts: [account("system", "me@example.test"), account("two", "t@example.test")] });
  await model.reload();
  await model.switchTo("two");
  await model.remove("two");
  assert.equal(model.state.activeId, "system");
  assert.equal(changes(), 2);
});
