/**
 * Shared types for the Obscura browser extraction modules. Types only, no runtime code.
 * Server-side only: never import this from a "use client" module.
 */

export type ObscuraMethod = "obscura-text" | "obscura-markdown" | "obscura-eval";

export type ObscuraAccuracy = "verified-on-page" | "approximate";

export type ObscuraDataType = "attraction-price" | "ticket-price" | "opening-hours" | "parking";

/** Day 0 = Sunday ... 6 = Saturday. Times are minutes from midnight. */
export interface HoursValue {
  days: Array<{
    day: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    intervals: Array<{ open: number; close: number }>;
  }>;
}

export interface ExtractionResult {
  dataType: ObscuraDataType;
  sourceUrl: string;
  sourceHost: string;
  /** ISO 8601, from the injected clock. */
  retrievedAt: string;
  method: ObscuraMethod;
  accuracy: ObscuraAccuracy;
  price?: { inr: number; kind: "entry" | "typical"; basis: string; needsReference: boolean };
  hours?: { text: string; days: HoursValue };
  /** One short plain-text parking sentence from the page (at most 240 characters). */
  parking?: { text: string };
}

export type CacheOutcome =
  | { kind: "value"; result: ExtractionResult }
  /** Failure, timeout, or no valid value: kept for a short time. */
  | { kind: "none" }
  /** Host block marker: kept for the block TTL. */
  | { kind: "blocked" };
