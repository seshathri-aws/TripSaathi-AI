/**
 * Bounded in-process cache for Obscura extraction outcomes. Server-side only.
 * Insertion-ordered map with oldest-first eviction (same style as lib/price-cache.ts).
 * The clock is injected by the caller; nothing here reads the system time.
 */
import { normalizeUrl } from "./policy";
import type {
  CacheOutcome,
  ExtractionResult,
  HoursValue,
  ObscuraAccuracy,
  ObscuraDataType,
  ObscuraMethod,
} from "./types";

export const EXTRACTION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const EXTRACTION_CACHE_NONE_TTL_MS = 5 * 60 * 1000;
export const EXTRACTION_CACHE_BLOCK_TTL_MS = 6 * 60 * 60 * 1000;
export const EXTRACTION_CACHE_MAX_ENTRIES = 200;

interface Entry {
  outcome: CacheOutcome;
  storedAt: number;
}

export class ExtractionCache {
  private readonly ttlMs: number;
  private readonly noneTtlMs: number;
  private readonly blockTtlMs: number;
  private readonly maxEntries: number;
  private readonly store = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(opts?: {
    ttlMs?: number;
    noneTtlMs?: number;
    blockTtlMs?: number;
    maxEntries?: number;
  }) {
    this.ttlMs = opts?.ttlMs ?? EXTRACTION_CACHE_TTL_MS;
    this.noneTtlMs = opts?.noneTtlMs ?? EXTRACTION_CACHE_NONE_TTL_MS;
    this.blockTtlMs = opts?.blockTtlMs ?? EXTRACTION_CACHE_BLOCK_TTL_MS;
    this.maxEntries = opts?.maxEntries ?? EXTRACTION_CACHE_MAX_ENTRIES;
  }

  private ttlFor(outcome: CacheOutcome): number {
    if (outcome.kind === "value") return this.ttlMs;
    if (outcome.kind === "none") return this.noneTtlMs;
    return this.blockTtlMs;
  }

  private isExpired(entry: Entry, nowMs: number): boolean {
    return nowMs - entry.storedAt >= this.ttlFor(entry.outcome);
  }

  /** An expired entry is deleted and treated as a miss. */
  get(key: string, nowMs: number): CacheOutcome | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (this.isExpired(entry, nowMs)) {
      this.store.delete(key);
      return undefined;
    }
    return entry.outcome;
  }

  /** Purge expired, then evict oldest until size < max; re-set moves the key to newest. */
  set(key: string, outcome: CacheOutcome, nowMs: number): void {
    this.store.delete(key);
    for (const [k, e] of this.store) {
      if (this.isExpired(e, nowMs)) this.store.delete(k);
    }
    if (this.maxEntries <= 0) return;
    while (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next();
      if (oldest.done) break;
      this.store.delete(oldest.value);
    }
    this.store.set(key, { outcome, storedAt: nowMs });
  }

  /** Concurrent callers with the same key share one `start()` call. Rejections are shared too, then cleared. */
  getOrStart<T>(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<T>;
    let p: Promise<T>;
    try {
      p = Promise.resolve(start());
    } catch (err) {
      p = Promise.reject(err);
    }
    const tracked = p.finally(() => {
      if (this.inFlight.get(key) === tracked) this.inFlight.delete(key);
    });
    this.inFlight.set(key, tracked);
    return tracked;
  }

  get size(): number {
    return this.store.size;
  }
}

/** Stable key from the normalised URL (no query or fragment) and the data type; null for an invalid URL. */
export function cacheKey(url: string, dataType: string): string | null {
  const n = normalizeUrl(url);
  if (!n) return null;
  return `${dataType}|${n}`;
}

export function serializeResult(r: ExtractionResult): string {
  return JSON.stringify(r);
}

const METHODS: readonly ObscuraMethod[] = ["obscura-text", "obscura-markdown", "obscura-eval"];
const ACCURACIES: readonly ObscuraAccuracy[] = ["verified-on-page", "approximate"];
const DATA_TYPES: readonly ObscuraDataType[] = ["attraction-price", "ticket-price", "opening-hours", "parking"];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseHoursValue(v: unknown): HoursValue | null {
  if (!isObj(v) || !Array.isArray(v.days)) return null;
  const days: HoursValue["days"] = [];
  for (const d of v.days) {
    if (!isObj(d)) return null;
    const day = d.day;
    if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) return null;
    if (!Array.isArray(d.intervals)) return null;
    const intervals: Array<{ open: number; close: number }> = [];
    for (const i of d.intervals) {
      if (!isObj(i)) return null;
      if (typeof i.open !== "number" || typeof i.close !== "number") return null;
      if (!Number.isFinite(i.open) || !Number.isFinite(i.close)) return null;
      intervals.push({ open: i.open, close: i.close });
    }
    days.push({ day: day as 0 | 1 | 2 | 3 | 4 | 5 | 6, intervals });
  }
  return { days };
}

/** Returns null (never throws) for anything that is not a valid serialised ExtractionResult. */
export function deserializeResult(s: string): ExtractionResult | null {
  try {
    if (typeof s !== "string") return null;
    const v: unknown = JSON.parse(s);
    if (!isObj(v)) return null;
    if (!DATA_TYPES.includes(v.dataType as ObscuraDataType)) return null;
    if (typeof v.sourceUrl !== "string" || typeof v.sourceHost !== "string") return null;
    if (typeof v.retrievedAt !== "string" || Number.isNaN(Date.parse(v.retrievedAt))) return null;
    if (!METHODS.includes(v.method as ObscuraMethod)) return null;
    if (!ACCURACIES.includes(v.accuracy as ObscuraAccuracy)) return null;

    const out: ExtractionResult = {
      dataType: v.dataType as ObscuraDataType,
      sourceUrl: v.sourceUrl,
      sourceHost: v.sourceHost,
      retrievedAt: v.retrievedAt,
      method: v.method as ObscuraMethod,
      accuracy: v.accuracy as ObscuraAccuracy,
    };

    if (v.price !== undefined) {
      const p = v.price;
      if (!isObj(p)) return null;
      if (typeof p.inr !== "number" || !Number.isFinite(p.inr)) return null;
      if (p.kind !== "entry" && p.kind !== "typical") return null;
      if (typeof p.basis !== "string" || typeof p.needsReference !== "boolean") return null;
      out.price = { inr: p.inr, kind: p.kind, basis: p.basis, needsReference: p.needsReference };
    }
    if (v.hours !== undefined) {
      const h = v.hours;
      if (!isObj(h) || typeof h.text !== "string") return null;
      const days = parseHoursValue(h.days);
      if (!days) return null;
      out.hours = { text: h.text, days };
    }
    if (v.parking !== undefined) {
      const p = v.parking;
      if (!isObj(p) || typeof p.text !== "string") return null;
      out.parking = { text: p.text };
    }
    return out;
  } catch {
    return null;
  }
}
