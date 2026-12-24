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

let lang = "en";
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => lang, setItem() {}, removeItem() {} },
});
const { windowLabelText } = await import("../src/window-label.ts");

test("English UI translates backend quota labels, including prefixed and suffixed ones", () => {
  lang = "en";
  assert.equal(windowLabelText("5 giờ"), "5 hours");
  assert.equal(windowLabelText("1 ngày"), "1 day");
  assert.equal(windowLabelText("Tuần"), "Weekly");
  assert.equal(windowLabelText("Số dư"), "Balance");
  assert.equal(windowLabelText("Codex Spark 5 giờ"), "Codex Spark 5 hours");
  assert.equal(windowLabelText("Codex Spark Tuần"), "Codex Spark Weekly");
  assert.equal(windowLabelText("14 ngày (us-east-1)"), "14 days (us-east-1)");
});

test("Vietnamese UI and labels without a translation stay unchanged", () => {
  lang = "vi";
  assert.equal(windowLabelText("5 giờ"), "5 giờ");
  lang = "en";
  assert.equal(windowLabelText("Token Plan"), "Token Plan");
  assert.equal(windowLabelText("constructor"), "constructor");
});

test("other UI languages use their own wording", () => {
  lang = "de";
  assert.equal(windowLabelText("5 giờ"), "5 Stunden");
  lang = "ja";
  assert.equal(windowLabelText("Tuần"), "週間");
});
