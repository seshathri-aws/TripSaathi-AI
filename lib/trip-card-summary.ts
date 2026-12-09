/**
 * Pure summary of a saved trip for the My Trips cards. Reads both stored shapes:
 *   - concierge chat draft: payload { context, dates, itinerary | null }
 *   - planner save:         payload { destination, origin, days, totalCost, pricing, itinerary }
 * Every field is optional. Malformed parts yield no field. Never throws, and no
 * returned string contains JSON, braces or "[object Object]".
 */
import type { StoredTrip } from "@/lib/trip-retention";

export interface TripCardStop {
  time?: string;
  name: string;
}

export interface TripCardDay {
  day: number;
  /** Display date such as "31 Dec 2026". */
  date?: string;
  title?: string;
  stops: TripCardStop[];
}

export interface TripCardSummary {
  title?: string;
  origin?: string;
  destination?: string;
  dateRange?: string;
  nights?: number;
  travellers?: string;
  budget?: string;
  diet?: string;
  pace?: string;
  dayCount?: number;
  stopCount?: number;
  totalInr?: number;
  days: TripCardDay[];
  heroPlaceName?: string;
}

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** A short, single-line, display-safe string; undefined for anything that looks like JSON or an object. */
export function cleanText(v: unknown, max = 120): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  if (!s || /[{}]|\[object/i.test(s) || s.startsWith("[")) return undefined;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface Ymd { y: number; m: number; d: number }

function parseYmd(v: unknown): Ymd | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v.trim());
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  return { y, m: mo, d };
}

const fmt = (x: Ymd) => `${x.d} ${MONTHS[x.m - 1]} ${x.y}`;
const dayNumber = (x: Ymd) => Math.round(Date.UTC(x.y, x.m - 1, x.d) / 86_400_000);

function finitePositive(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function travellersText(raw: unknown): string | undefined {
  if (!isRec(raw)) return undefined;
  const adults = finitePositive(raw.adults) ?? 0;
  const children = finitePositive(raw.children) ?? 0;
  const total = Math.floor(adults) + Math.floor(children);
  return total > 0 ? plural(total, "traveller", "travellers") : undefined;
}

function budgetText(ctx: Rec): string | undefined {
  const b = ctx.budget;
  if (isRec(b)) {
    const amt = finitePositive(b.amountInr);
    if (amt) {
      const basis = b.basis === "perPerson" ? " per person" : b.basis === "total" ? " total" : "";
      return `₹${Math.round(amt).toLocaleString("en-IN")}${basis}`;
    }
  }
  return cleanText(ctx.budgetLevel, 40);
}

function readDays(itinerary: unknown): TripCardDay[] {
  if (!isRec(itinerary) || !Array.isArray(itinerary.days)) return [];
  const out: TripCardDay[] = [];
  itinerary.days.forEach((raw, i) => {
    if (!isRec(raw)) return;
    const acts = Array.isArray(raw.activities) ? raw.activities : [];
    const stops: TripCardStop[] = [];
    for (const a of acts) {
      if (!isRec(a)) continue;
      const name = cleanText(a.title);
      if (!name) continue;
      const time = cleanText(a.time, 20);
      stops.push(time ? { time, name } : { name });
    }
    const n = finitePositive(raw.day);
    const ymd = parseYmd(raw.date);
    const day: TripCardDay = { day: n ? Math.floor(n) : i + 1, stops };
    if (ymd) day.date = fmt(ymd);
    const title = cleanText(raw.title);
    if (title) day.title = title;
    out.push(day);
  });
  return out;
}

export function summarizeTrip(trip: StoredTrip): TripCardSummary {
  const out: TripCardSummary = { days: [] };
  try {
    const title = cleanText(trip?.name);
    if (title) out.title = title;
    const payload: Rec = isRec(trip?.payload) ? trip.payload : {};
    const ctx: Rec = isRec(payload.context) ? payload.context : {};
    const dates: Rec = isRec(payload.dates) ? payload.dates : {};

    const destination = cleanText(ctx.destination) ?? cleanText(payload.destination);
    const origin = cleanText(ctx.origin) ?? cleanText(payload.origin);
    if (destination) out.destination = destination;
    if (origin) out.origin = origin;

    const travellers = travellersText(ctx.travellers);
    if (travellers) out.travellers = travellers;
    const budget = budgetText(ctx);
    if (budget) out.budget = budget;
    const diet = cleanText(ctx.diet, 40);
    if (diet && diet.toLowerCase() !== "none") out.diet = diet;
    const pace = cleanText(ctx.pace, 40);
    if (pace) out.pace = pace;

    const days = readDays(payload.itinerary);
    out.days = days;
    if (days.length > 0) {
      out.dayCount = days.length;
      out.stopCount = days.reduce((n, d) => n + d.stops.length, 0);
    }
    const hero = isRec(payload.itinerary) && Array.isArray(payload.itinerary.days)
      ? firstPlaceName(payload.itinerary.days)
      : undefined;
    if (hero) out.heroPlaceName = hero;

    const total = isRec(payload.itinerary)
      ? finitePositive(payload.itinerary.totalCost) ?? finitePositive(payload.totalCost)
      : finitePositive(payload.totalCost);
    if (total) out.totalInr = Math.round(total);

    // Dates: explicit hints first, else the itinerary's own first and last day.
    const start = parseYmd(dates.departDate) ?? parseYmd(dates.checkIn) ?? firstDate(payload.itinerary, "first");
    const end = parseYmd(dates.returnDate) ?? parseYmd(dates.checkOut) ?? firstDate(payload.itinerary, "last");
    if (start) {
      const sameDay = !end || dayNumber(end) <= dayNumber(start);
      out.dateRange = sameDay ? fmt(start) : `${fmt(start)} – ${fmt(end)}`;
      if (!sameDay) out.nights = dayNumber(end) - dayNumber(start);
    }
    if (out.nights === undefined && days.length > 1) out.nights = days.length - 1;
    if (out.dayCount === undefined) {
      const n = finitePositive(ctx.durationDays) ?? finitePositive(payload.days);
      if (n) out.dayCount = Math.floor(n);
    }
  } catch {
    /* total: return what has been collected so far */
  }
  return out;
}

function firstDate(itinerary: unknown, which: "first" | "last"): Ymd | undefined {
  if (!isRec(itinerary) || !Array.isArray(itinerary.days) || itinerary.days.length === 0) return undefined;
  const list = itinerary.days;
  const d = list[which === "first" ? 0 : list.length - 1];
  return isRec(d) ? parseYmd(d.date) : undefined;
}

function firstPlaceName(days: unknown[]): string | undefined {
  for (const d of days) {
    if (!isRec(d) || !Array.isArray(d.activities)) continue;
    for (const a of d.activities) {
      if (!isRec(a)) continue;
      const n = cleanText(a.placeName) ?? (a.verified === true ? cleanText(a.title) : undefined);
      if (n) return n;
    }
  }
  return undefined;
}

/** Format a rupee amount for display, e.g. "₹1,25,000". */
export function formatInr(n: number): string {
  return `₹${Math.round(n).toLocaleString("en-IN")}`;
}
