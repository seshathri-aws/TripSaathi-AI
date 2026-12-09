/**
 * Pure extraction for the Obscura browser step. No I/O, no clock reads (the caller passes
 * `nowMs`), never throws. Server-side only: never import this from a "use client" module.
 *
 * Page text is untrusted data. It is sanitised and length-limited here, read only by the
 * existing price extractor and validators, and never treated as instructions. Only validated
 * numbers, the host, the accuracy value and hours rebuilt from parsed structure leave this
 * module. Page text is never copied into a result.
 */
import { PRICE_MAX_INR } from "@/lib/price-limits";
import { extractPrices } from "@/lib/price-extractor";
import { pickWebPriceChecked } from "@/lib/itinerary/enrichment";
import { isInjectionText } from "@/lib/grounding/sanitize";
import { hasCertaintyClaim } from "@/lib/itinerary/labels";
import { isValidWebFields } from "@/lib/web-price-sources";
import type { BudgetLevel, CityTier, CostClass } from "@/lib/cost-caps";
import type { ObscuraPage } from "@/lib/providers/obscura";
import { MAX_SNIPPET_CHARS, MAX_TITLE_CHARS, type EvidenceSet } from "@/lib/web-pricing/evidence";
import type { PlaceKey, ResearchKind } from "@/lib/web-pricing/query-planner";
import type { HoursValue, ObscuraAccuracy } from "@/lib/obscura/types";

export const MAX_PAGE_CHARS = 20000;
export const MAX_BASIS_CHARS = 120;
const NAME_DISTANCE = 200;
const MAX_WINDOWS = 12;
const MAX_INTERVALS_PER_DAY = 3;

// ---------------------------------------------------------------------------
// Sanitising and windows
// ---------------------------------------------------------------------------

const ZERO_WIDTH = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/g;

function cutChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

/**
 * Removes control and zero-width characters, collapses whitespace runs to one space, trims,
 * and truncates to `max` (default 20000) characters. Non-string input gives "".
 */
export function sanitizePageText(raw: unknown, max: number = MAX_PAGE_CHARS): string {
  try {
    if (typeof raw !== "string") return "";
    const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_PAGE_CHARS;
    const head = raw.length > limit * 4 ? raw.slice(0, limit * 4) : raw;
    const cleaned = head
      .replace(ZERO_WIDTH, "")
      .replace(CONTROL, " ")
      .replace(/\s+/g, " ")
      .trim();
    return cutChars(cleaned, limit).trim();
  } catch {
    return "";
  }
}

export interface TextWindow {
  /** Start of the window in the input text. */
  offset: number;
  text: string;
  /** Index of the marker match that produced the window. */
  at: number;
}

/**
 * Windows of at most `width` characters around each marker match (about 40% before the
 * marker, the rest after). Markers inside the previous window are skipped. At most 12 windows.
 */
export function windowsAround(text: string, markers: RegExp, width: number = MAX_SNIPPET_CHARS): TextWindow[] {
  const out: TextWindow[] = [];
  try {
    if (typeof text !== "string" || text.length === 0) return out;
    const w = Number.isFinite(width) && width >= 10 ? Math.floor(width) : MAX_SNIPPET_CHARS;
    const flags = markers.flags.includes("g") ? markers.flags : markers.flags + "g";
    const re = new RegExp(markers.source, flags);
    const before = Math.floor(w * 0.4);
    let prevEnd = -1;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null && out.length < MAX_WINDOWS) {
      if (m[0].length === 0) re.lastIndex += 1;
      if (m.index < prevEnd) continue;
      const start = Math.max(0, m.index - before);
      const end = Math.min(text.length, start + w);
      const raw = text.slice(start, end);
      const lead = raw.length - raw.trimStart().length;
      const t = raw.trim();
      if (t.length === 0) continue;
      out.push({ offset: start + lead, text: t, at: m.index });
      prevEnd = end;
    }
  } catch {
    // return what we have
  }
  return out;
}

/** True when `name` occurs within `maxDistance` characters of the price offset. */
export function nameNearPrice(
  pageText: string,
  name: string,
  priceOffset: number,
  maxDistance: number = NAME_DISTANCE,
): boolean {
  try {
    if (typeof pageText !== "string" || typeof name !== "string") return false;
    const n = name.trim().toLowerCase();
    if (n.length < 2 || !Number.isFinite(priceOffset)) return false;
    const hay = pageText.toLowerCase();
    let from = 0;
    for (;;) {
      const idx = hay.indexOf(n, from);
      if (idx < 0) return false;
      const gap = idx >= priceOffset ? idx - priceOffset : Math.max(0, priceOffset - (idx + n.length));
      if (gap <= maxDistance) return true;
      from = idx + 1;
    }
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Evidence for the existing validators
// ---------------------------------------------------------------------------

const FREE_MARKER = /free\s+(?:entry|admission)|no\s+(?:entry\s+)?(?:fee|charge)|entry\s+is\s+free|admission\s+is\s+free/gi;

function safeHttpsNoFragment(url: unknown): URL | null {
  try {
    if (typeof url !== "string") return null;
    const u = new URL(url.trim());
    if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return null;
    u.hash = "";
    return u;
  } catch {
    return null;
  }
}

/**
 * Builds a synthetic EvidenceSet with one snippet of at most 240 characters, cut from the
 * page window that best holds a price (preferring a window with `name` nearby). The set's
 * `checkedAtMs` is `nowMs`. `offsets` maps the snippet URL to the marker index in the
 * sanitised page text. The set has no snippets when the page has no price marker.
 */
export function buildPageEvidence(
  page: ObscuraPage,
  key: PlaceKey,
  kind: ResearchKind,
  nowMs: number,
  name?: string,
): { set: EvidenceSet; offsets: Map<string, number>; text: string } {
  const offsets = new Map<string, number>();
  const empty: EvidenceSet = { key, kind, snippets: [], checkedAtMs: nowMs };
  try {
    const u = safeHttpsNoFragment(page?.finalUrl);
    const text = sanitizePageText(page?.text);
    if (!u || !text) return { set: empty, offsets, text };
    const markerSet = new Set<number>();
    for (const c of extractPrices(text).candidates) markerSet.add(c.index);
    const free = new RegExp(FREE_MARKER.source, "gi");
    let fm: RegExpExecArray | null;
    while ((fm = free.exec(text)) !== null && markerSet.size < 24) markerSet.add(fm.index);
    const marks = [...markerSet].sort((a, b) => a - b);
    const windows: TextWindow[] = [];
    let prevEnd = -1;
    for (const at of marks) {
      if (at < prevEnd || windows.length >= MAX_WINDOWS) continue;
      const start = Math.max(0, at - Math.floor(MAX_SNIPPET_CHARS * 0.4));
      const end = Math.min(text.length, start + MAX_SNIPPET_CHARS);
      const raw = text.slice(start, end);
      const lead = raw.length - raw.trimStart().length;
      const t = raw.trim();
      if (!t) continue;
      windows.push({ offset: start + lead, text: t, at });
      prevEnd = end;
    }
    if (windows.length === 0) return { set: empty, offsets, text };
    let best = windows[0];
    if (typeof name === "string" && name.trim().length >= 2) {
      const near = windows.find((x) => nameNearPrice(text, name, x.at));
      if (near) best = near;
    }
    const title = cutChars(sanitizePageText(page?.title, MAX_TITLE_CHARS), MAX_TITLE_CHARS);
    const url = u.toString();
    offsets.set(url, best.at);
    return {
      set: {
        key,
        kind,
        snippets: [{ title, text: cutChars(best.text, MAX_SNIPPET_CHARS), url, host: u.hostname }],
        checkedAtMs: nowMs,
      },
      offsets,
      text,
    };
  } catch {
    return { set: empty, offsets, text: "" };
  }
}

/** Fixed texts. The host is trimmed so the whole text stays within 120 characters. */
export function buildObscuraBasis(accuracy: ObscuraAccuracy, host: string): string {
  const h = typeof host === "string" ? host.trim() : "";
  const [head, tail] =
    accuracy === "verified-on-page"
      ? ["Figure read on the ", " page for this place."]
      : ["Approximate figure from ", ". Check before you go."];
  const room = Math.max(0, MAX_BASIS_CHARS - head.length - tail.length);
  const out = `${head}${h.slice(0, room)}${tail}`;
  return hasCertaintyClaim(out) ? (accuracy === "verified-on-page" ? "Figure read on this page." : "Approximate figure. Check before you go.") : out;
}

export interface PagePriceOptions {
  name: string;
  primaryType?: string | null;
  key: PlaceKey;
  costClass: CostClass;
  budget: BudgetLevel;
  tier: CityTier;
  nowMs: number;
}
export interface PagePrice {
  inr: number;
  kind: "entry";
  basis: string;
  needsReference: boolean;
  accuracy: ObscuraAccuracy;
  sourceUrl: string;
  sourceHost: string;
  /** ISO 8601 of `nowMs`. */
  retrievedAt: string;
}

/**
 * Runs the existing validators (extractPrices, checkWebCitation, assessWebPrice through
 * pickWebPriceChecked, then isValidWebFields) on one rendered page. Returns undefined when no
 * value is accepted. The page text itself is never returned.
 */
export function extractPriceFromPage(page: ObscuraPage, opts: PagePriceOptions): PagePrice | undefined {
  try {
    const { set, text } = buildPageEvidence(page, opts.key, "entry-fee", opts.nowMs, opts.name);
    if (set.snippets.length === 0) return undefined;
    const picked = pickWebPriceChecked(
      set,
      {
        evidence: set,
        kind: "entry-fee",
        costClass: opts.costClass,
        costBasis: "person",
        budget: opts.budget,
        tier: opts.tier,
      },
      { placeName: opts.name, primaryType: opts.primaryType ?? null },
    );
    if (!picked) return undefined;
    const acc = picked.price;
    const u = safeHttpsNoFragment(acc.sourceUrl);
    if (!u) return undefined;
    const sourceUrl = u.toString();
    const sourceHost = u.hostname;
    const retrievedAt = new Date(opts.nowMs).toISOString();
    if (!Number.isInteger(acc.inr) || acc.inr < 0 || acc.inr > PRICE_MAX_INR) return undefined;
    if (!isValidWebFields({ sourceUrl, sourceHost, checkedAt: retrievedAt })) return undefined;

    // Accuracy: is the item name within 200 characters of a figure matching the accepted amount?
    let near = false;
    if (acc.inr === 0) {
      const re = new RegExp(FREE_MARKER.source, "gi");
      let m: RegExpExecArray | null;
      while (!near && (m = re.exec(text)) !== null) near = nameNearPrice(text, opts.name, m.index);
    } else {
      for (const c of extractPrices(text).candidates) {
        if (c.min <= acc.inr && acc.inr <= c.max && nameNearPrice(text, opts.name, c.index)) {
          near = true;
          break;
        }
      }
    }
    const accuracy: ObscuraAccuracy = near ? "verified-on-page" : "approximate";
    return {
      inr: acc.inr,
      kind: "entry",
      basis: buildObscuraBasis(accuracy, sourceHost),
      needsReference: picked.needsReference,
      accuracy,
      sourceUrl,
      sourceHost,
      retrievedAt,
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Opening hours
// ---------------------------------------------------------------------------

type Day = 0 | 1 | 2 | 3 | 4 | 5 | 6;
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
/** Display order Mon..Sun. */
const DISPLAY_ORDER: readonly Day[] = [1, 2, 3, 4, 5, 6, 0];

const DAY_WORD = String.raw`(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)`;
const TIME = String.raw`\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?`;
const SEPT = String.raw`\s*(?:-|–|—|to)\s*`;
const INTERVAL = `${TIME}${SEPT}${TIME}`;
const HOURS_RE = new RegExp(
  String.raw`(?<![a-z])(?:(daily|every\s*day)|(${DAY_WORD})(?:\s*(?:-|–|—|to|through|thru)\s*(${DAY_WORD}))?)(?![a-z])\s*[:,]?\s*(${INTERVAL}(?:\s*(?:,|and|&)\s*${INTERVAL})*)`,
  "gi",
);
const TIME_RE = new RegExp(String.raw`^(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?(?:m\.?)?$`, "i");

function dayOf(word: string): Day | null {
  const k = word.slice(0, 3).toLowerCase();
  const i = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(k);
  return i < 0 ? null : (i as Day);
}

function minutesOf(raw: string): number | null {
  const s = raw.trim().replace(/\s+/g, "");
  const m = TIME_RE.exec(s);
  if (!m) return null;
  const hasMer = m[3] !== undefined;
  if (!hasMer && m[2] === undefined) return null; // bare "9" is ambiguous
  let h = Number(m[1]);
  const min = m[2] === undefined ? 0 : Number(m[2]);
  if (!Number.isInteger(h) || min > 59) return null;
  if (hasMer) {
    if (h < 1 || h > 12) return null;
    const pm = m[3]!.toLowerCase() === "p";
    h = (h % 12) + (pm ? 12 : 0);
  } else if (h > 23) {
    return null;
  }
  return h * 60 + min;
}

function daysBetween(a: Day, b: Day): Day[] {
  const out: Day[] = [];
  let d: number = a;
  for (let i = 0; i < 7; i++) {
    out.push(d as Day);
    if (d === b) break;
    d = (d + 1) % 7;
  }
  return out;
}

/**
 * Parses `Day[-Day] hh:mm-hh:mm` families ("Mon-Fri 09:00-17:00", "Daily 9am-6pm", several
 * intervals per day). Returns null when nothing matches, an interval ends before it starts
 * (overnight is not guessed), intervals overlap, or a day has more than 3 intervals.
 */
export function parseHours(text: string): HoursValue | null {
  try {
    if (typeof text !== "string" || text.length === 0) return null;
    const src = sanitizePageText(text);
    const byDay = new Map<Day, Array<{ open: number; close: number }>>();
    const re = new RegExp(HOURS_RE.source, HOURS_RE.flags);
    let m: RegExpExecArray | null;
    let any = false;
    while ((m = re.exec(src)) !== null) {
      let days: Day[];
      if (m[1]) days = [0, 1, 2, 3, 4, 5, 6];
      else {
        const a = dayOf(m[2] ?? "");
        const b = m[3] ? dayOf(m[3]) : a;
        if (a === null || b === null) return null;
        days = daysBetween(a, b);
      }
      const parts = (m[4] ?? "").split(/\s*(?:,|and|&)\s*/i);
      for (const p of parts) {
        const halves = p.split(/\s*(?:-|–|—|\bto\b)\s*/i);
        if (halves.length !== 2) return null;
        const open = minutesOf(halves[0]);
        const close = minutesOf(halves[1]);
        if (open === null || close === null || close <= open) return null;
        for (const d of days) {
          const list = byDay.get(d) ?? [];
          if (!list.some((x) => x.open === open && x.close === close)) list.push({ open, close });
          byDay.set(d, list);
        }
      }
      any = true;
    }
    if (!any) return null;
    const outDays: HoursValue["days"] = [];
    for (let d = 0 as number; d < 7; d++) {
      const list = byDay.get(d as Day);
      if (!list) continue;
      list.sort((x, y) => x.open - y.open);
      if (list.length > MAX_INTERVALS_PER_DAY) return null;
      for (let i = 1; i < list.length; i++) if (list[i].open < list[i - 1].close) return null;
      outDays.push({ day: d as Day, intervals: list });
    }
    return outDays.length > 0 ? { days: outDays } : null;
  } catch {
    return null;
  }
}

function hhmm(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Canonical text, for example "Mon-Fri 09:00-17:00; Sat 10:00-14:00". Rebuilt from structure only. */
export function formatHours(h: HoursValue): string {
  try {
    const map = new Map<Day, string>();
    for (const d of h?.days ?? []) {
      const ints = [...d.intervals].sort((a, b) => a.open - b.open);
      if (ints.length === 0) continue;
      map.set(d.day, ints.map((i) => `${hhmm(i.open)}-${hhmm(i.close)}`).join(", "));
    }
    if (map.size === 7 && new Set(map.values()).size === 1) return `Daily ${[...map.values()][0]}`;
    const parts: string[] = [];
    let i = 0;
    while (i < DISPLAY_ORDER.length) {
      const first = map.get(DISPLAY_ORDER[i]);
      if (first === undefined) {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < DISPLAY_ORDER.length && map.get(DISPLAY_ORDER[j + 1]) === first) j++;
      const a = DAY_NAMES[DISPLAY_ORDER[i]];
      const b = DAY_NAMES[DISPLAY_ORDER[j]];
      const label = j > i ? `${a}-${b}` : a;
      parts.push(`${label} ${first}`);
      i = j + 1;
    }
    return parts.join("; ");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Parking
// ---------------------------------------------------------------------------

export const MAX_PARKING_CHARS = 240;
const PARKING_WORD = /\b(?:parking|car[\s-]?parks?|valet|park\s+at|park\s+(?:your|the)\s+car)\b/i;
const PARKING_AMOUNT = /(?:\b(?:aed|inr|usd|eur|gbp|rs\.?)\s*\d|[₹$€£]\s*\d|\d\s*(?:aed|inr|rs\b)|\bfree\b|\bcomplimentary\b)/i;
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\s+[|•·]\s+/;

/** Plain text only: no tags, no links, no markdown characters, no leftover list marks. */
function plainParkingText(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, " ")
    .replace(/[`*_#<>[\]{}\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Finds one short sentence about parking (parking, car park, valet, park at, parking fee).
 * A sentence with an amount or "free" wins over one without. The text is sanitised, stripped to
 * plain text and cut at 240 characters. A sentence that looks like an instruction to a model, or
 * that claims certainty, is skipped. Never throws.
 */
export function extractParkingFromPage(page: ObscuraPage): { text: string } | undefined {
  try {
    const text = sanitizePageText(page?.text);
    if (!text) return undefined;
    let plain: string | undefined;
    let withAmount: string | undefined;
    for (const raw of text.split(SENTENCE_SPLIT)) {
      if (raw.length > 4000 || !PARKING_WORD.test(raw)) continue;
      const s = cutChars(plainParkingText(raw), MAX_PARKING_CHARS).trim();
      if (s.length < 8 || !PARKING_WORD.test(s)) continue;
      if (isInjectionText(raw) || hasCertaintyClaim(s)) continue;
      if (PARKING_AMOUNT.test(s)) {
        withAmount = s;
        break;
      }
      plain ??= s;
    }
    const out = withAmount ?? plain;
    return out ? { text: out } : undefined;
  } catch {
    return undefined;
  }
}

const HOURS_MARKER = /opening\s+hours|timings?|opens?\b|open\s+daily|visiting\s+hours|hours/gi;

/**
 * Finds hours in the windows around hours-related words on the page. The returned text is
 * rebuilt from the parsed structure, never copied from the page.
 */
export function extractHoursFromPage(page: ObscuraPage): { text: string; days: HoursValue } | undefined {
  try {
    const text = sanitizePageText(page?.text);
    if (!text) return undefined;
    for (const w of windowsAround(text, HOURS_MARKER, 300)) {
      const days = parseHours(w.text);
      if (!days) continue;
      const out = formatHours(days);
      if (out && out.length <= MAX_SNIPPET_CHARS) return { text: out, days };
    }
  } catch {
    // fall through
  }
  return undefined;
}
