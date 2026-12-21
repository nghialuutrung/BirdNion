import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/shortcut-keys.ts", import.meta.url), "utf8");
const { popoverShortcutFromKey } = await import("data:text/javascript;base64," + Buffer.from(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString("base64"));

const key = (code, modifiers = {}) => ({
  code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
  getModifierState: () => false,
  ...modifiers,
});

test("records physical keys in the native shortcut syntax", () => {
  assert.equal(popoverShortcutFromKey(key("KeyB", { ctrlKey: true, altKey: true })), "Ctrl+Alt+B");
  assert.equal(popoverShortcutFromKey(key("F4", { metaKey: true, shiftKey: true })), "Shift+Super+F4");
  assert.equal(popoverShortcutFromKey(key("Digit2", { ctrlKey: true })), "Ctrl+2");
});

test("ignores typing, modifiers alone, and AltGraph", () => {
  assert.equal(popoverShortcutFromKey(key("KeyA", { shiftKey: true })), undefined);
  assert.equal(popoverShortcutFromKey(key("ControlLeft", { ctrlKey: true })), undefined);
  assert.equal(popoverShortcutFromKey(key("KeyE", {
    ctrlKey: true, altKey: true, getModifierState: () => true,
  })), undefined);
});
