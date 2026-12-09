import { describe, it, expect } from "vitest";
import { summarizeTrip, type TripCardSummary } from "@/lib/trip-card-summary";
import type { StoredTrip } from "@/lib/trip-retention";

const trip = (payload: unknown, name = "Trip to Dubai"): StoredTrip => ({
  tripId: "t1",
  owner: "o",
  clientDraftId: "d1",
  name,
  status: "planning",
  payload: payload as Record<string, unknown>,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
});

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => strings(x, out));
  return out;
}

function expectClean(s: TripCardSummary) {
  for (const str of strings(s)) {
    expect(str).not.toMatch(/[{}]/);
    expect(str).not.toContain('"destination":');
    expect(str).not.toContain("[object Object]");
  }
}

describe("summarizeTrip", () => {
  it("reads a full planner payload with an itinerary", () => {
    const s = summarizeTrip(
      trip({
        destination: "Goa",
        origin: "Delhi",
        days: 2,
        totalCost: 24500,
        itinerary: {
          title: "Goa",
          totalCost: 24500,
          days: [
            { day: 1, date: "2026-12-30", title: "Beaches", activities: [{ time: "09:00", title: "Baga Beach" }, { title: "Fort Aguada" }] },
            { day: 2, date: "2026-12-31", activities: [{ time: "10:00", title: "Basilica of Bom Jesus" }] },
          ],
        },
      }),
    );
    expect(s.destination).toBe("Goa");
    expect(s.origin).toBe("Delhi");
    expect(s.dayCount).toBe(2);
    expect(s.stopCount).toBe(3);
    expect(s.nights).toBe(1);
    expect(s.totalInr).toBe(24500);
    expect(s.dateRange).toBe("30 Dec 2026 – 31 Dec 2026");
    expect(s.days[0]).toEqual({
      day: 1,
      date: "30 Dec 2026",
      title: "Beaches",
      stops: [{ time: "09:00", name: "Baga Beach" }, { name: "Fort Aguada" }],
    });
    expectClean(s);
  });

  it("reads a concierge draft payload without an itinerary", () => {
    const s = summarizeTrip(
      trip({
        context: { destination: "Paris", origin: "Mumbai", travellers: { adults: 2, children: 1 }, budget: { amountInr: 150000, basis: "total" }, diet: "vegetarian", pace: "relaxed" },
        dates: { departDate: "2026-05-01", returnDate: "2026-05-06" },
        itinerary: null,
      }),
    );
    expect(s.days).toEqual([]);
    expect(s.destination).toBe("Paris");
    expect(s.travellers).toBe("3 travellers");
    expect(s.budget).toBe("₹1,50,000 total");
    expect(s.diet).toBe("vegetarian");
    expect(s.nights).toBe(5);
    expectClean(s);
  });

  it("handles the screenshot payload", () => {
    const s = summarizeTrip(
      trip({ context: { destination: "Dubai" }, dates: { checkIn: "2026-12-31", departDate: "2026-12-31" } }),
    );
    expect(s.destination).toBe("Dubai");
    expect(s.dateRange).toBe("31 Dec 2026");
    expect(s.days).toEqual([]);
    expect(s.nights).toBeUndefined();
    expectClean(s);
  });

  it("never throws or leaks JSON for malformed values", () => {
    const bad: unknown[] = [
      null,
      undefined,
      "x",
      [],
      { context: "oops", dates: 5, itinerary: "no" },
      { context: { destination: { a: 1 }, travellers: [1], budget: { amountInr: "lots" } }, dates: { departDate: "31/12/2026" } },
      { destination: '{"destination":"Dubai"}', itinerary: { days: [null, 3, { activities: [null, { title: { x: 1 } }, { title: "[object Object]" }] }] } },
      { itinerary: { days: "nope" }, totalCost: NaN },
    ];
    for (const p of bad) {
      const s = summarizeTrip(trip(p, '{"name":1}'));
      expect(Array.isArray(s.days)).toBe(true);
      expectClean(s);
    }
    expect(() => summarizeTrip(null as unknown as StoredTrip)).not.toThrow();
  });
});
