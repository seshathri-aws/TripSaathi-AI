/**
 * Rewrites foreign-currency amounts on a rendered page ("AED 169", "169 AED", "Dhs. 169") as
 * "INR <n>" using the existing FX path, so the INR-only extractors and validators can read them.
 * Pure apart from the injected rates call. Never throws; returns the page unchanged when there is
 * no such amount or no rate. Server-side only.
 */
import { localToInr } from "@/lib/currency/format";
import { FX_ALLOWED, getRates as defaultGetRates, type FxResult } from "@/lib/currency/fx-service";
import type { ObscuraPage } from "@/lib/providers/obscura";

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
/** "Dh", "Dhs", "Dhs." are the usual written forms of AED. */
const DIRHAM = /\b(?:Dhs?|DHS?)\.?\s?(?=\d)/g;
const LOCAL_AMOUNT = new RegExp(String.raw`\b([A-Z]{3})\s?(${NUM})(?![\d])|(?<![\d.,])(${NUM})\s?([A-Z]{3})\b`, "g");
const MAX_CODES = 2;

export type RatesFn = (symbols: string[]) => Promise<FxResult>;

export async function pageWithLocalPricesAsInr(
  page: ObscuraPage,
  getRates: RatesFn = (s) => defaultGetRates(s),
): Promise<ObscuraPage> {
  try {
    const raw = typeof page?.text === "string" ? page.text : "";
    if (!raw) return page;
    const text = raw.replace(DIRHAM, "AED ");
    const codes: string[] = [];
    for (const m of text.matchAll(LOCAL_AMOUNT)) {
      const code = m[1] ?? m[4];
      if (code && code !== "INR" && FX_ALLOWED.has(code) && !codes.includes(code)) codes.push(code);
    }
    if (codes.length === 0) return page;
    const use = codes.slice(0, MAX_CODES);
    const fx = await getRates(use);
    if (!fx || !fx.available || !fx.rates) return page;
    const rates = fx.rates;
    const out = text.replace(LOCAL_AMOUNT, (whole: string, c1?: string, n1?: string, n2?: string, c2?: string) => {
      const code = c1 ?? c2 ?? "";
      const rate = rates[code];
      if (!use.includes(code) || typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return whole;
      const amount = Number((n1 ?? n2 ?? "").replace(/,/g, ""));
      if (!Number.isFinite(amount)) return whole;
      const inr = localToInr(amount, rate);
      return Number.isFinite(inr) && inr >= 0 ? `INR ${inr}` : whole;
    });
    return out === raw ? page : { ...page, text: out };
  } catch {
    return page;
  }
}
