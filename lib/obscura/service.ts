/**
 * Obscura extraction service (SERVER-ONLY). Orchestrates triggers, candidate selection, access
 * policy, robots.txt, cache, the sidecar client and the pure extractors for the stops that
 * SearXNG left without a price or opening hours. Never throws, never logs URLs, hosts, page
 * text or errors: one counts-only `[obscura-health]` line per call.
 * Do not import from a "use client" module.
 *
 * Import cycle note: `extract.ts` imports `pickWebPriceChecked` from
 * `lib/itinerary/enrichment.ts`. This module is therefore never imported by `enrichment.ts`
 * (not even lazily). `enrichment.ts` receives the service through `deps.obscura` and may use
 * `import type { ExtractionService } from "@/lib/obscura/service"`, which is erased at build.
 * `lib/obscura/wiring.ts` (the only value importer, with tests) creates the service.
 *
 * Requirements: 2.6, 3.9, 4.6, 4.7, 4.8, 4.10, 6.6, 7.2, 7.3, 8.1-8.4, 9.4, 11.6, 12.6.
 */
import { obscuraRuntimeConfig, type ObscuraRuntimeConfig } from "@/lib/config";
import type { BudgetLevel, CityTier, CostClass } from "@/lib/cost-caps";
import { MIN_STEP_MS } from "@/lib/itinerary/constants";
import { MAX_SNIPPET_CHARS } from "@/lib/web-pricing/evidence";
import {
  obscuraRender,
  type ObscuraFetch,
  type ObscuraOutcome,
  type ObscuraPage,
  type ObscuraRenderOptions,
  type ObscuraRenderRequest,
} from "@/lib/providers/obscura";
import { isValidWebFields } from "@/lib/web-price-sources";
import type { EvidenceSet } from "@/lib/web-pricing/evidence";
import { pickCandidateUrls } from "./candidates";
import { ExtractionCache, cacheKey } from "./cache";
import { extractHoursFromPage, extractParkingFromPage, extractPriceFromPage } from "./extract";
import { pageWithLocalPricesAsInr, type RatesFn } from "./local-currency";
import {
  HostGate,
  Semaphore,
  isAllowedCandidate,
  parseRobots,
  robotsAllows,
  type RobotsRules,
} from "./policy";
import { needsHours, needsPrice } from "./triggers";
import type { ExtractionResult } from "./types";

export type { ExtractionResult } from "./types";

/** Agent token matched against robots.txt groups. */
export const OBSCURA_AGENT_TOKEN = "TripGenieBot";
/** At most this many page opens per `extractForStops` call (robots.txt fetches excluded). */
export const MAX_PAGES_PER_CALL = 6;
/** At most this many Candidate_URLs per stop. */
export const MAX_URLS_PER_STOP = 2;
const ROBOTS_TIMEOUT_MS = 2000;
const ROBOTS_NONE_TTL_MS = 5 * 60 * 1000;
const ROBOTS_MAX_ENTRIES = 200;
/** Slack for the local race around a client call (the client has its own timer). */
const CALL_SLACK_MS = 250;

export interface ExtractionStopInput {
  placeId: string;
  name: string;
  primaryType: string | null;
  /** Defaults to "sight". Meals are never attempted. */
  kind?: "sight" | "meal";
  needPrice: boolean;
  needHours: boolean;
  /**
   * The stop has no parking detail yet. Parking rides along on pages opened for price or hours.
   * A stop that needs only parking may open up to MAX_URLS_PER_STOP pages, after all price/hours
   * stops, inside the same per-call page cap.
   */
  needParking?: boolean;
  /** The SearXNG evidence set already built for this stop. */
  evidence: EvidenceSet | undefined;
  costClass: CostClass;
  budget: BudgetLevel;
  tier: CityTier;
}

export interface ExtractionServiceDeps {
  client?: typeof obscuraRender;
  fetchImpl?: ObscuraFetch;
  now?: () => number;
  cache?: ExtractionCache;
  gate?: HostGate;
  semaphore?: Semaphore;
  config?: ObscuraRuntimeConfig;
  /** INR -> currency rates for foreign amounts on a page. Defaults to the app FX service. */
  getRates?: RatesFn;
  /** Receives the one counts-only line. Defaults to console.info. */
  logger?: (line: string) => void;
}

export interface ExtractionService {
  extractForStops(
    stops: readonly ExtractionStopInput[],
    opts: { budgetMs: number },
  ): Promise<Map<string, ExtractionResult[]>>;
}

export interface ObscuraHealthCounts {
  attempts: number;
  ok: number;
  blocked: number;
  timeout: number;
  failed: number;
  skipped: number;
}

type Counts = ObscuraHealthCounts;

/** Pure. The only text ever logged. */
export function formatHealthLine(c: Counts): string {
  const n = (v: number) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return `[obscura-health] attempts=${n(c.attempts)} ok=${n(c.ok)} blocked=${n(c.blocked)} timeout=${n(c.timeout)} failed=${n(c.failed)} skipped=${n(c.skipped)}`;
}

interface Run {
  deadline: number;
  signal: AbortSignal;
  counts: Counts;
  blockedHosts: Set<string>;
  pages: number;
  finished: boolean;
}

interface Wants {
  price: boolean;
  hours: boolean;
  parking: boolean;
}

interface UrlValues {
  price?: ExtractionResult;
  hours?: ExtractionResult;
  parking?: ExtractionResult;
}

interface RobotsEntry {
  rules: RobotsRules | null;
  at: number;
  ttl: number;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function sameSiteHosts(host: string): string[] {
  const bare = host.replace(/^www\./, "");
  return Array.from(new Set([host, bare, `www.${bare}`]));
}

const TICKET_HINT = /ticket|admission|entry[-\s]?fee/i;

function sleepSentinel<T>(ms: number, value: T): { promise: Promise<T>; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>((resolve) => {
    t = setTimeout(() => resolve(value), Math.max(0, ms));
  });
  return { promise, cancel: () => t !== undefined && clearTimeout(t) };
}

export function createExtractionService(deps: ExtractionServiceDeps = {}): ExtractionService {
  const now = deps.now ?? (() => Date.now());
  const client = deps.client ?? obscuraRender;
  const logger = deps.logger ?? ((line: string) => console.info(line));
  const robotsStore = new Map<string, RobotsEntry>();
  const robotsInflight = new Map<string, Promise<RobotsRules | null | "skip">>();

  let cache = deps.cache;
  let gate = deps.gate;
  let semaphore = deps.semaphore;

  function ensureShared(cfg: ObscuraRuntimeConfig): { cache: ExtractionCache; gate: HostGate; semaphore: Semaphore } {
    const c: ExtractionCache = cache ?? new ExtractionCache({ ttlMs: cfg.cacheTtlMs, blockTtlMs: cfg.blockTtlMs });
    const g: HostGate = gate ?? new HostGate({ intervalMs: cfg.domainIntervalMs, blockTtlMs: cfg.blockTtlMs });
    const s: Semaphore = semaphore ?? new Semaphore(cfg.maxConcurrency);
    cache = c;
    gate = g;
    semaphore = s;
    return { cache: c, gate: g, semaphore: s };
  }

  async function callClient(
    run: Run,
    cfg: ObscuraRuntimeConfig,
    req: ObscuraRenderRequest,
  ): Promise<ObscuraOutcome> {
    const opts: ObscuraRenderOptions = { signal: run.signal };
    if (deps.fetchImpl) opts.fetchImpl = deps.fetchImpl;
    const guard = sleepSentinel<"timeout">(req.timeoutMs + CALL_SLACK_MS, "timeout");
    try {
      const winner = await Promise.race([
        client(req, { baseUrl: cfg.baseUrl, token: cfg.token, header: cfg.header }, opts),
        guard.promise,
      ]);
      return winner === "timeout" ? { kind: "timeout" } : winner;
    } catch {
      return { kind: "failed" };
    } finally {
      guard.cancel();
    }
  }

  function count(run: Run, outcome: ObscuraOutcome["kind"]): void {
    run.counts.attempts++;
    if (outcome === "ok") run.counts.ok++;
    else if (outcome === "blocked") run.counts.blocked++;
    else if (outcome === "timeout") run.counts.timeout++;
    else run.counts.failed++;
  }

  function markBlocked(
    run: Run,
    shared: { cache: ExtractionCache; gate: HostGate },
    host: string,
    retryAfterSec: number | undefined,
  ): void {
    const at = now();
    run.blockedHosts.add(host);
    shared.gate.markBlocked(host, at, retryAfterSec);
    const k = cacheKey(`https://${host}/`, "blocked-host");
    if (k) shared.cache.set(k, { kind: "blocked" }, at);
  }

  function hostIsBlocked(run: Run, shared: { cache: ExtractionCache; gate: HostGate }, host: string): boolean {
    if (run.blockedHosts.has(host)) return true;
    const at = now();
    if (shared.gate.isBlocked(host, at)) return true;
    const k = cacheKey(`https://${host}/`, "blocked-host");
    return !!k && shared.cache.get(k, at)?.kind === "blocked";
  }

  /** Allowed rules, null when the URL must not be opened, "skip" when there was no budget. */
  function getRobots(
    run: Run,
    cfg: ObscuraRuntimeConfig,
    shared: { cache: ExtractionCache; gate: HostGate; semaphore: Semaphore },
    host: string,
    userAgent: string,
  ): Promise<RobotsRules | null | "skip"> {
    const at = now();
    const cached = robotsStore.get(host);
    if (cached) {
      if (at - cached.at < cached.ttl) return Promise.resolve(cached.rules);
      robotsStore.delete(host);
    }
    const pending = robotsInflight.get(host);
    if (pending) return pending;

    const p = (async (): Promise<RobotsRules | null | "skip"> => {
      let release: (() => void) | undefined;
      try {
        if (run.deadline - now() < MIN_STEP_MS) return "skip";
        release = await shared.semaphore.acquire();
        const remaining = run.deadline - now();
        if (run.finished || remaining < MIN_STEP_MS) return "skip";
        if (hostIsBlocked(run, shared, host)) return null;
        const outcome = await callClient(run, cfg, {
          url: `https://${host}/robots.txt`,
          allowedHosts: sameSiteHosts(host),
          timeoutMs: Math.max(1, Math.min(ROBOTS_TIMEOUT_MS, remaining)),
          userAgent,
          kind: "robots",
        });
        count(run, outcome.kind);
        let rules: RobotsRules | null;
        let ttl = cfg.cacheTtlMs;
        if (outcome.kind === "ok") rules = parseRobots(outcome.page.text);
        else if (outcome.kind === "not-found") rules = { groups: [] };
        else {
          rules = null;
          ttl = ROBOTS_NONE_TTL_MS;
          if (outcome.kind === "blocked") markBlocked(run, shared, host, outcome.retryAfterSec);
        }
        if (robotsStore.size >= ROBOTS_MAX_ENTRIES) {
          const oldest = robotsStore.keys().next();
          if (!oldest.done) robotsStore.delete(oldest.value);
        }
        robotsStore.set(host, { rules, at: now(), ttl });
        return rules;
      } catch {
        return null;
      } finally {
        release?.();
      }
    })();
    robotsInflight.set(host, p);
    void p.finally(() => {
      if (robotsInflight.get(host) === p) robotsInflight.delete(host);
    });
    return p;
  }

  /** Opens one page (after robots) and extracts the wanted values. Never throws. */
  async function openAndExtract(
    run: Run,
    cfg: ObscuraRuntimeConfig,
    shared: { cache: ExtractionCache; gate: HostGate; semaphore: Semaphore },
    stop: ExtractionStopInput,
    url: string,
    host: string,
    wants: Wants,
  ): Promise<UrlValues | "skipped"> {
    const userAgent = `${OBSCURA_AGENT_TOKEN}/1.0 (+${cfg.contact})`;
    const robots = await getRobots(run, cfg, shared, host, userAgent);
    if (robots === "skip" || robots === null) return "skipped";
    let pathAndQuery = "/";
    try {
      const u = new URL(url);
      pathAndQuery = u.pathname + u.search;
    } catch {
      return "skipped";
    }
    if (!robotsAllows(robots, pathAndQuery, OBSCURA_AGENT_TOKEN)) return "skipped";

    const release = await shared.semaphore.acquire();
    try {
      // Everything from here to recordOpen is synchronous so concurrent callers cannot interleave.
      const at = now();
      const remaining = run.deadline - at;
      if (run.finished || run.signal.aborted || remaining < MIN_STEP_MS) return "skipped";
      if (run.pages >= MAX_PAGES_PER_CALL) return "skipped";
      if (hostIsBlocked(run, shared, host) || !shared.gate.canOpen(host, at)) return "skipped";
      run.pages++;
      shared.gate.recordOpen(host, at);

      const hosts = sameSiteHosts(host);
      const outcome = await callClient(run, cfg, {
        url,
        allowedHosts: hosts,
        timeoutMs: Math.max(1, Math.min(cfg.pageTimeoutMs, remaining)),
        userAgent,
        kind: "page",
      });
      count(run, outcome.kind);

      const values: UrlValues = {};
      const stamp = now();
      const keyPrice = cacheKey(url, "attraction-price");
      const keyHours = cacheKey(url, "opening-hours");
      const keyParking = cacheKey(url, "parking");

      if (outcome.kind === "blocked") {
        markBlocked(run, shared, host, outcome.retryAfterSec);
        return values;
      }
      if (outcome.kind !== "ok") {
        if (wants.price && keyPrice) shared.cache.set(keyPrice, { kind: "none" }, stamp);
        if (wants.hours && keyHours) shared.cache.set(keyHours, { kind: "none" }, stamp);
        if (wants.parking && keyParking) shared.cache.set(keyParking, { kind: "none" }, stamp);
        return values;
      }

      const page: ObscuraPage = outcome.page;
      const finalHost = hostOf(page.finalUrl);
      const finalOk =
        !!finalHost &&
        hosts.includes(finalHost) &&
        isAllowedCandidate(page.finalUrl, cfg.denylistExtra) !== null;

      if (finalOk && finalHost) {
        if (wants.price) {
          const inrPage = await pageWithLocalPricesAsInr(page, deps.getRates);
          const price = extractPriceFromPage(inrPage, {
            name: stop.name,
            primaryType: stop.primaryType,
            key: stop.placeId,
            costClass: stop.costClass,
            budget: stop.budget,
            tier: stop.tier,
            nowMs: stamp,
          });
          if (price) {
            const ticket = TICKET_HINT.test(price.sourceUrl) || TICKET_HINT.test(page.title);
            values.price = {
              dataType: ticket ? "ticket-price" : "attraction-price",
              sourceUrl: price.sourceUrl,
              sourceHost: price.sourceHost,
              retrievedAt: price.retrievedAt,
              method: page.method,
              accuracy: price.accuracy,
              price: {
                inr: price.inr,
                kind: price.kind,
                basis: price.basis,
                needsReference: price.needsReference,
              },
            };
          }
        }
        if (wants.hours) {
          const h = extractHoursFromPage(page);
          const retrievedAt = new Date(stamp).toISOString();
          if (h && isValidWebFields({ sourceUrl: page.finalUrl, sourceHost: finalHost, checkedAt: retrievedAt })) {
            values.hours = {
              dataType: "opening-hours",
              sourceUrl: page.finalUrl,
              sourceHost: finalHost,
              retrievedAt,
              method: page.method,
              accuracy: "approximate",
              hours: { text: h.text, days: h.days },
            };
          }
        }
        if (wants.parking) {
          const pk = extractParkingFromPage(page);
          const retrievedAt = new Date(stamp).toISOString();
          if (
            pk &&
            pk.text.length >= 1 &&
            pk.text.length <= MAX_SNIPPET_CHARS &&
            isValidWebFields({ sourceUrl: page.finalUrl, sourceHost: finalHost, checkedAt: retrievedAt })
          ) {
            values.parking = {
              dataType: "parking",
              sourceUrl: page.finalUrl,
              sourceHost: finalHost,
              retrievedAt,
              method: page.method,
              accuracy: "approximate",
              parking: { text: pk.text },
            };
          }
        }
      }

      if (wants.parking && keyParking) {
        shared.cache.set(keyParking, values.parking ? { kind: "value", result: values.parking } : { kind: "none" }, stamp);
      }
      if (wants.price && keyPrice) {
        shared.cache.set(keyPrice, values.price ? { kind: "value", result: values.price } : { kind: "none" }, stamp);
      }
      if (wants.hours && keyHours) {
        shared.cache.set(keyHours, values.hours ? { kind: "value", result: values.hours } : { kind: "none" }, stamp);
      }
      return values;
    } catch {
      return "skipped";
    } finally {
      release();
    }
  }

  async function tryUrl(
    run: Run,
    cfg: ObscuraRuntimeConfig,
    shared: { cache: ExtractionCache; gate: HostGate; semaphore: Semaphore },
    stop: ExtractionStopInput,
    url: string,
    wants: Wants,
  ): Promise<UrlValues> {
    const host = hostOf(url);
    const keyPrice = cacheKey(url, "attraction-price");
    const keyHours = cacheKey(url, "opening-hours");
    const keyParking = cacheKey(url, "parking");
    if (!host || !keyPrice || !keyHours || !keyParking) {
      run.counts.skipped++;
      return {};
    }

    // Cache: a value or a recorded "none" for every wanted type means no new page open.
    // Parking never forces a page open for a stop that wants price or hours: it only rides along.
    const at = now();
    const cp = wants.price ? shared.cache.get(keyPrice, at) : undefined;
    const ch = wants.hours ? shared.cache.get(keyHours, at) : undefined;
    const ck = wants.parking ? shared.cache.get(keyParking, at) : undefined;
    const priceCovered = !wants.price || (cp !== undefined && cp.kind !== "blocked");
    const hoursCovered = !wants.hours || (ch !== undefined && ch.kind !== "blocked");
    const parkingCovered = !wants.parking || (ck !== undefined && ck.kind !== "blocked");
    const primary = wants.price || wants.hours;
    if (primary ? priceCovered && hoursCovered : parkingCovered) {
      const out: UrlValues = {};
      if (cp?.kind === "value") out.price = cp.result;
      if (ch?.kind === "value") out.hours = ch.result;
      if (ck?.kind === "value") out.parking = ck.result;
      return out;
    }

    if (hostIsBlocked(run, shared, host)) {
      run.counts.skipped++;
      return {};
    }

    const tag = `page|${wants.price ? "p" : ""}${wants.hours ? "h" : ""}${wants.parking ? "k" : ""}|${stop.placeId}`;
    const flightKey = cacheKey(url, tag);
    if (!flightKey) {
      run.counts.skipped++;
      return {};
    }
    const res = await shared.cache.getOrStart(flightKey, () =>
      openAndExtract(run, cfg, shared, stop, url, host, wants),
    );
    if (res === "skipped") {
      run.counts.skipped++;
      return {};
    }
    return res;
  }

  async function runStop(
    run: Run,
    cfg: ObscuraRuntimeConfig,
    shared: { cache: ExtractionCache; gate: HostGate; semaphore: Semaphore },
    stop: ExtractionStopInput,
    out: Map<string, ExtractionResult[]>,
  ): Promise<void> {
    try {
      const kind = stop.kind ?? "sight";
      const wants: Wants = {
        price: !!stop.needPrice && needsPrice({ kind, price: undefined }),
        hours: !!stop.needHours && needsHours({ kind, hoursUnlisted: true }),
        parking: !!stop.needParking && kind === "sight",
      };
      if (!wants.price && !wants.hours && !wants.parking) return;
      const primary = wants.price || wants.hours;
      const urls = pickCandidateUrls(stop.evidence, {
        denylistExtra: cfg.denylistExtra,
        placeName: stop.name,
        max: MAX_URLS_PER_STOP,
      });
      if (urls.length === 0) {
        run.counts.skipped++;
        return;
      }
      const found: ExtractionResult[] = [];
      let gotPrice = false;
      let gotHours = false;
      let gotParking = false;
      for (const url of urls) {
        if (run.finished) break;
        const w: Wants = {
          price: wants.price && !gotPrice,
          hours: wants.hours && !gotHours,
          parking: wants.parking && !gotParking,
        };
        // Parking alone never keeps a price/hours stop going to another page.
        if (primary ? !w.price && !w.hours : !w.parking) break;
        const v = await tryUrl(run, cfg, shared, stop, url, w);
        if (v.parking && !gotParking) {
          found.push(v.parking);
          gotParking = true;
        }
        if (v.price && !gotPrice) {
          found.push(v.price);
          gotPrice = true;
        }
        if (v.hours && !gotHours) {
          found.push(v.hours);
          gotHours = true;
        }
      }
      if (found.length > 0 && !run.finished) out.set(stop.placeId, found);
    } catch {
      // keep the SearXNG result
    }
  }

  async function extractForStops(
    stops: readonly ExtractionStopInput[],
    opts: { budgetMs: number },
  ): Promise<Map<string, ExtractionResult[]>> {
    const result = new Map<string, ExtractionResult[]>();
    try {
      const cfg = deps.config ?? obscuraRuntimeConfig();
      if (!cfg || !Array.isArray(stops) || stops.length === 0) return result;
      const budget = typeof opts?.budgetMs === "number" && Number.isFinite(opts.budgetMs) ? opts.budgetMs : 0;
      const counts: Counts = { attempts: 0, ok: 0, blocked: 0, timeout: 0, failed: 0, skipped: 0 };
      const wanting = stops.filter((s) => s && (s.needPrice || s.needHours || s.needParking));
      if (wanting.length === 0) return result;

      if (budget < MIN_STEP_MS) {
        counts.skipped = wanting.length;
        emit(counts);
        return result;
      }

      const shared = ensureShared(cfg);
      const controller = new AbortController();
      const run: Run = {
        deadline: now() + Math.min(budget, cfg.maxBudgetMs),
        signal: controller.signal,
        counts,
        blockedHosts: new Set<string>(),
        pages: 0,
        finished: false,
      };
      // Stops that need a price go before stops that only need hours (stable order otherwise).
      // Stops that need only parking run last, after every price/hours stop has finished, so they
      // can only use page opens that those stops left unused.
      const primaryStops = wanting.filter((s) => s.needPrice || s.needHours);
      const ordered = [...primaryStops.filter((s) => s.needPrice), ...primaryStops.filter((s) => !s.needPrice)];
      const parkingOnly = wanting.filter((s) => !s.needPrice && !s.needHours);
      const gathered = new Map<string, ExtractionResult[]>();
      const timer = sleepSentinel<"budget">(Math.min(budget, cfg.maxBudgetMs), "budget");
      try {
        await Promise.race([
          (async () => {
            await Promise.all(ordered.map((s) => runStop(run, cfg, shared, s, gathered)));
            await Promise.all(parkingOnly.map((s) => runStop(run, cfg, shared, s, gathered)));
          })(),
          timer.promise,
        ]);
      } finally {
        timer.cancel();
        run.finished = true;
        controller.abort();
      }
      for (const [k, v] of gathered) result.set(k, [...v]);
      emit(counts);
    } catch {
      // never throws
    }
    return result;
  }

  function emit(c: Counts): void {
    try {
      if (c.attempts + c.skipped > 0) logger(formatHealthLine(c));
    } catch {
      // logging never affects the result
    }
  }

  return { extractForStops };
}
