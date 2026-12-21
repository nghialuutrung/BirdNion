import test from "node:test";
import assert from "node:assert/strict";
import { currencies, resolveCurrency, formatDisplayCost } from "../src/currency.ts";

test("automatic currency uses the system region and falls back to USD", () => {
  assert.equal(resolveCurrency("auto", "vi-VN"), "VND");
  assert.equal(resolveCurrency("auto", "en-IE"), "EUR");
  assert.equal(resolveCurrency("auto", "ar-EG"), "USD");
  assert.equal(resolveCurrency("JPY", "en-US"), "JPY");
});

test("display conversion uses the cached rate or the offline rate without changing USD amounts", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map([["birdnion.preferredCurrencyCode", "VND"]]);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, value: { getItem: key => values.get(key) ?? null },
  });
  try {
    assert.match(formatDisplayCost(2), new RegExp((2 * currencies.VND).toLocaleString("en-US")));
    values.set("birdnion.exchangeRates", JSON.stringify({ rates: { VND: 10000 } }));
    assert.match(formatDisplayCost(2), /20,000/);
    values.set("birdnion.preferredCurrencyCode", "USD");
    assert.equal(formatDisplayCost(2), "$2.00");
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});
