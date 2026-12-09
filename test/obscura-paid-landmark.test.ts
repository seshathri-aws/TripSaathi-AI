import { describe, expect, it } from "vitest";
import { enrichStops, type EnrichInput, type EnrichmentDeps } from "@/lib/itinerary/enrichment";
import { isLikelyPaidAttraction } from "@/lib/itinerary/paid-landmark";
import { applyPriceFallback, type FallbackStopInput } from "@/lib/itinerary/price-fallback";
import { priceTierText } from "@/lib/price-tier-text";
import { pickCandidateUrls, hostSpellsPlaceName } from "@/lib/obscura/candidates";
import { pageWithLocalPricesAsInr } from "@/lib/obscura/local-currency";
import { createExtractionService, type ExtractionStopInput } from "@/lib/obscura/service";
import type { ObscuraRuntimeConfig } from "@/lib/config";
import type { ObscuraOutcome, ObscuraRenderRequest } from "@/lib/providers/obscura";
import type { SearxngFetch } from "@/lib/providers/searxng";
import { createEvidenceCache } from "@/lib/web-pricing/evidence-cache";
import { createLimiter } from "@/lib/grounding/limiter";
import type { ResearchConfig } from "@/lib/web-pricing/service";
import type { Activity } from "@/lib/types";

const T0 = Date.UTC(2025, 5, 1, 10, 0, 0);
const ON: ResearchConfig = { enabled: true, baseUrl: "https://sx.example.test", secretHeader: null };
const CTX = { destination: "Dubai", budgetLevel: "mid" };

// Live check (task 15): https://www.burjkhalifa.ae/ answers a Cloudflare "Just a moment" challenge
// (HTTP 403, about 266 characters of text, no price) to Obscura, so the official page cannot be
// read. This fixture is what a reachable ticket page would contain.
const BURJ_PAGE =
  "At the Top, Burj Khalifa. Observation deck tickets. At the Top, Level 124 and 125: Adult AED 169. Peak hours cost more. Children under 3 free.";
const AED_PER_INR = 0.04; // 169 AED -> INR 4225

const burj: EnrichInput = {
  placeId: "burj",
  name: "Burj Khalifa",
  // Google Places New returns this primaryType and types for the Burj Khalifa landmark.
  primaryType: "tourist_attraction",
  kind: "sight",
};

function okRes(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

/** SearXNG fake with a third-party "free entry" snippet and the official ticket page. */
const searx: SearxngFetch = async () =>
  okRes({
    results: [
      {
        title: "Downtown Dubai walk",
        content: "The Dubai Fountain show beside Burj Khalifa has free entry and views of the tower.",
        url: "https://blog.example.org/downtown",
        engine: "ddg",
      },
      {
        title: "At the Top Burj Khalifa tickets",
        content: "Book observation deck visits at Burj Khalifa.",
        url: "https://www.burjkhalifa.ae/en/tickets",
        engine: "ddg",
      },
    ],
  });

function cfg(): ObscuraRuntimeConfig {
  return {
    baseUrl: "https://sidecar.invalid",
    token: "tok",
    header: null,
    contact: "https://contact.invalid/about",
    denylistExtra: [],
    domainIntervalMs: 0,
    maxConcurrency: 2,
    pageTimeoutMs: 4000,
    maxBudgetMs: 60_000,
    cacheTtlMs: 3_600_000,
    blockTtlMs: 900_000,
  };
}

function service(pageText: string) {
  const calls: ObscuraRenderRequest[] = [];
  const client = async (req: ObscuraRenderRequest): Promise<ObscuraOutcome> => {
    calls.push(req);
    if (req.kind === "robots") return { kind: "not-found" };
    return { kind: "ok", page: { finalUrl: req.url, status: 200, title: "At the Top tickets", text: pageText, method: "obscura-text" } };
  };
  const svc = createExtractionService({
    client: client as never,
    config: cfg(),
    now: () => T0,
    logger: () => undefined,
    getRates: async () => ({ available: true, base: "INR", date: "2025-06-01", rates: { AED: AED_PER_INR } }),
  });
  return { svc, calls };
}

function deps(extra: EnrichmentDeps = {}): EnrichmentDeps {
  return { fetchImpl: searx, config: ON, cache: createEvidenceCache(), limiter: createLimiter(5), now: () => T0, ...extra };
}

describe("isLikelyPaidAttraction", () => {
  it("flags landmarks and attraction types, not parks or beaches", () => {
    expect(isLikelyPaidAttraction("Burj Khalifa", "tourist_attraction")).toBe(true);
    expect(isLikelyPaidAttraction("At the Top", null)).toBe(true);
    expect(isLikelyPaidAttraction("Dubai Aquarium", "aquarium")).toBe(true);
    expect(isLikelyPaidAttraction("Louvre Museum", "museum")).toBe(true);
    expect(isLikelyPaidAttraction("Jumeirah Beach", "beach")).toBe(false);
    expect(isLikelyPaidAttraction("Burj Park", "park")).toBe(false);
    expect(isLikelyPaidAttraction("Calangute Beach", "tourist_attraction")).toBe(false);
    expect(isLikelyPaidAttraction(undefined, undefined)).toBe(false);
  });
});

describe("Burj Khalifa is never shown as free", () => {
  it("without Obscura, a third-party 'free entry' snippet no longer becomes a free price", async () => {
    const r = await enrichStops([burj], CTX, deps());
    const s = r.stops.get("burj")!;
    expect(s.webDetails.checked).toBe(true);
    expect(s.price).toBeUndefined();
  });

  it("a genuine free place keeps its free price from a 'free entry' snippet", async () => {
    const beachSearx: SearxngFetch = async () =>
      okRes({
        results: [
          { title: "Calangute Beach guide", content: "Calangute Beach in Goa has free entry all day.", url: "https://site1.example.org/b", engine: "ddg" },
        ],
      });
    const beach: EnrichInput = { placeId: "b1", name: "Calangute Beach", primaryType: "beach", kind: "sight" };
    const r = await enrichStops([beach], { destination: "Goa", budgetLevel: "mid" }, deps({ fetchImpl: beachSearx }));
    expect(r.stops.get("b1")?.price?.inr).toBe(0);
  });

  it("with Obscura, the official page 'At the Top ... Adult AED 169' gives an INR price with its source", async () => {
    const h = service(BURJ_PAGE);
    const r = await enrichStops([burj], CTX, deps({ obscura: h.svc }));
    const s = r.stops.get("burj")!;
    expect(s.price?.inr).toBe(4225);
    expect(s.price?.kind).toBe("entry");
    expect(s.price?.sourceUrl).toBe("https://www.burjkhalifa.ae/en/tickets");
    expect(s.price?.sourceHost).toBe("www.burjkhalifa.ae");
    expect(typeof s.price?.checkedAt).toBe("string");
    expect(r.sources.some((x) => x.host === "www.burjkhalifa.ae")).toBe(true);
    // The official host is opened, the blog is not.
    expect(h.calls.filter((c) => c.kind === "page").map((c) => c.url)).toEqual(["https://www.burjkhalifa.ae/en/tickets"]);
  });

  it("the service reports accuracy verified-on-page for the converted figure", async () => {
    const h = service(BURJ_PAGE);
    const input: ExtractionStopInput = {
      placeId: "burj",
      name: "Burj Khalifa",
      primaryType: "tourist_attraction",
      kind: "sight",
      needPrice: true,
      needHours: false,
      evidence: {
        key: "burj",
        kind: "entry-fee",
        snippets: [
          { title: "At the Top", text: "Burj Khalifa tickets", url: "https://www.burjkhalifa.ae/en/tickets", host: "www.burjkhalifa.ae" },
        ],
        checkedAtMs: T0,
      } as never,
      costClass: "paid-sight",
      budget: "mid",
      tier: "metro",
    };
    const res = (await h.svc.extractForStops([input], { budgetMs: 20_000 })).get("burj");
    expect(res?.[0].price?.inr).toBe(4225);
    expect(res?.[0].accuracy).toBe("verified-on-page");
  });

  it("when the official page is unreadable (Cloudflare challenge), no price and no free label appear", async () => {
    const h = service("www.burjkhalifa.ae Performing security verification This website uses a security service to protect against malicious bots.");
    const r = await enrichStops([burj], CTX, deps({ obscura: h.svc }));
    expect(r.stops.get("burj")?.price).toBeUndefined();
  });

  it("Google priceLevel FREE and an AI 0-0 estimate are dropped, so the label is not 'free'", async () => {
    const stop: FallbackStopInput = {
      placeId: "burj",
      title: "Burj Khalifa",
      day: 1,
      costClass: "paid-sight",
      costBasis: "person",
      primaryType: "tourist_attraction",
    };
    const out = await applyPriceFallback([stop], CTX, {
      fetchPriceInfo: async () => ({ level: 0, range: null }),
      invokeModel: async () => JSON.stringify({ estimates: [{ id: "s0", lowInr: 0, highInr: 0, basis: "usually free" }] }),
      now: () => T0,
      remainingMs: () => 20_000,
    });
    const fb = out.fallback.get("burj");
    expect(fb?.google).toBeUndefined();
    expect(fb?.ai).toBeUndefined();
    const act = { title: "Burj Khalifa", cost: 0, ...(fb ? { priceFallback: fb } : {}) } as unknown as Activity;
    expect(priceTierText(act).text).not.toMatch(/free/i);
  });

  it("Google priceLevel FREE stays for a genuinely free place", async () => {
    const stop: FallbackStopInput = {
      placeId: "park",
      title: "Safa Park",
      day: 1,
      costClass: "free-sight",
      costBasis: "person",
      primaryType: "park",
    };
    const out = await applyPriceFallback([stop], CTX, {
      fetchPriceInfo: async () => ({ level: 0, range: null }),
      invokeModel: async () => "{}",
      now: () => T0,
      remainingMs: () => 20_000,
    });
    expect(out.fallback.get("park")?.google?.level).toBe(0);
  });
});

describe("local currency on a page", () => {
  const page = (text: string) => ({ finalUrl: "https://www.burjkhalifa.ae/en/tickets", status: 200, title: "t", text, method: "obscura-text" as const });
  const rates = async () => ({ available: true, base: "INR" as const, date: "2025-06-01", rates: { AED: 0.04 } });

  it("rewrites AED, Dhs and trailing-code amounts as INR", async () => {
    const out = await pageWithLocalPricesAsInr(page("Adult AED 169. Child Dhs. 100. Family 1,000 AED."), rates);
    expect(out.text).toBe("Adult INR 4225. Child INR 2500. Family INR 25000.");
  });

  it("leaves a page without foreign amounts untouched and makes no rates call", async () => {
    const p = page("Adult INR 500 per person. Opening 9-5.");
    let called = false;
    const out = await pageWithLocalPricesAsInr(p, async () => {
      called = true;
      return { available: false };
    });
    expect(out).toBe(p);
    expect(called).toBe(false);
  });

  it("leaves the page unchanged when no rate is available", async () => {
    const p = page("Adult AED 169.");
    const out = await pageWithLocalPricesAsInr(p, async () => ({ available: false }));
    expect(out).toBe(p);
  });
});

describe("official host ranking", () => {
  it("a host that spells the place name is opened first", () => {
    expect(hostSpellsPlaceName("www.burjkhalifa.ae", "Burj Khalifa")).toBe(true);
    expect(hostSpellsPlaceName("viator.com", "Burj Khalifa")).toBe(false);
    const set = {
      key: "k",
      kind: "entry-fee",
      checkedAtMs: T0,
      snippets: [
        { title: "a", text: "x", url: "https://viator.example.com/burj", host: "viator.example.com" },
        { title: "b", text: "x", url: "https://getyourguide.example.com/burj", host: "getyourguide.example.com" },
        { title: "c", text: "x", url: "https://www.burjkhalifa.ae/en/tickets", host: "www.burjkhalifa.ae" },
      ],
    };
    const urls = pickCandidateUrls(set as never, { placeName: "Burj Khalifa" });
    expect(urls[0]).toBe("https://www.burjkhalifa.ae/en/tickets");
  });
});
