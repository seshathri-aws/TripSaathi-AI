import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TripCard } from "@/components/my-trips-client";
import type { StoredTrip } from "@/lib/trip-retention";

const base = (payload: Record<string, unknown>, status = "planning"): StoredTrip => ({
  tripId: "t1",
  owner: "o",
  clientDraftId: "d1",
  name: "Trip to Dubai",
  status,
  payload,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
});

const noop = () => {};
const render = (trip: StoredTrip, open: boolean) =>
  renderToStaticMarkup(
    createElement(TripCard, { trip, kind: "itinerary", open, busy: false, onView: noop, onEdit: noop, onDelete: noop, resumeHref: "/plan?trip=t1" }),
  );

describe("My Trips card", () => {
  it("expanded card shows the day list and stop names, no raw JSON", () => {
    const html = render(
      base({
        context: { destination: "Dubai", origin: "Delhi" },
        dates: { departDate: "2026-12-31" },
        itinerary: {
          days: [{ day: 1, date: "2026-12-31", activities: [{ time: "09:00", title: "Burj Khalifa" }, { time: "13:00", title: "Dubai Mall" }] }],
        },
      }),
      true,
    );
    expect(html).toContain("Day 1");
    expect(html).toContain("Burj Khalifa");
    expect(html).toContain("Dubai Mall");
    expect(html).toContain("Hide details");
    expect(html).toContain("Resume in Planner");
    expect(html).not.toContain("{");
    expect(html).not.toContain("&quot;destination&quot;");
    expect(html).not.toContain('"destination":');
    expect(html).not.toContain("[object Object]");
  });

  it("shows an empty state, not JSON, for the screenshot payload", () => {
    const html = render(base({ context: { destination: "Dubai" }, dates: { checkIn: "2026-12-31", departDate: "2026-12-31" } }), true);
    expect(html).toContain("No itinerary saved yet");
    expect(html).toContain("Resume in Planner");
    expect(html).not.toContain("{");
    expect(html).not.toContain("&quot;checkIn&quot;");
    expect(html).not.toContain("[object Object]");
  });

  it("collapsed card keeps View, Edit and Delete labels", () => {
    const html = render(base({ context: { destination: "Dubai" } }), false);
    for (const label of [">View<", ">Edit<", ">Delete<"]) expect(html).toContain(label);
    expect(html).not.toContain("my-trips__detail");
  });
});
