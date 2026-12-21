export const CURRENCY_KEY = "birdnion.preferredCurrencyCode";
export const CURRENCY_EVENT = "birdnion-currency-changed";
const RATES_KEY = "birdnion.exchangeRates";
export const currencies = {
  USD: 1, VND: 25962, GBP: 0.79, EUR: 0.92, CZK: 21, CNY: 7.27, JPY: 154,
  KRW: 1428.9, CAD: 1.38, AUD: 1.55, HKD: 7.8, TWD: 32.3, SGD: 1.34,
  INR: 84.5, CHF: 0.8, AED: 3.6725, TRY: 48.5, NZD: 1.761, SEK: 9.908,
  NOK: 9.48, DKK: 6.554, PLN: 3.838, BRL: 5.117, MXN: 17.47,
  ZAR: 16.36, THB: 33.37, IDR: 17836, UAH: 44.86,
};
type Currency = keyof typeof currencies;
type Rates = Partial<Record<Currency, number>>;
const regions: Record<string, Currency> = {
  VN: "VND", GB: "GBP", CZ: "CZK", CN: "CNY", JP: "JPY", KR: "KRW",
  CA: "CAD", AU: "AUD", HK: "HKD", TW: "TWD", SG: "SGD", IN: "INR",
  CH: "CHF", AE: "AED", TR: "TRY", NZ: "NZD", SE: "SEK", NO: "NOK",
  DK: "DKK", PL: "PLN", BR: "BRL", MX: "MXN", ZA: "ZAR", TH: "THB",
  ID: "IDR", UA: "UAH",
};
for (const region of "AT BE CY DE EE ES FI FR GR HR IE IT LT LU LV MT NL PT SI SK".split(" ")) regions[region] = "EUR";

export function resolveCurrency(preference: string, locale: string): Currency {
  if (preference === "auto") return regions[new Intl.Locale(locale).maximize().region ?? ""] ?? "USD";
  return Object.prototype.hasOwnProperty.call(currencies, preference) ? preference as Currency : "USD";
}

function cache(): { timestamp: number; rates: Rates } | undefined {
  try { return JSON.parse(globalThis.localStorage?.getItem(RATES_KEY) ?? "null") ?? undefined; }
  catch { return undefined; }
}

export function currencyPreference(): string {
  return globalThis.localStorage?.getItem(CURRENCY_KEY) ?? "auto";
}

export async function refreshCurrencyRates(load: () => Promise<Rates>): Promise<boolean> {
  if (resolveCurrency(currencyPreference(), navigator.language) === "USD") return false;
  const previous = cache();
  if (previous && Date.now() - previous.timestamp < 86_400_000) return false;
  const rates = await load();
  if (!Object.keys(rates).length) return false;
  localStorage.setItem(RATES_KEY, JSON.stringify({ timestamp: Date.now(), rates }));
  return true;
}

export function formatDisplayCost(amount: number, whole = false): string {
  const currency = resolveCurrency(currencyPreference(), globalThis.navigator?.language ?? "en-US");
  const rate = cache()?.rates?.[currency];
  if (currency === "USD") {
    const digits = whole || amount >= 1000 ? 0 : 2;
    return "$" + amount.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  const converted = amount * (typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : currencies[currency]);
  const digits = whole || converted >= 100 ? 0 : 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(converted);
}
