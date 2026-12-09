"use client";

/**
 * My_Trips_Page client (Task 35.2) — design section
 * "Booking Site (Hopper-style Multi-page Experience) → My_Trips_Page (Req 27)".
 *
 * Binds to the account trips API at `/api/trips`. The server derives the owner
 * from the verified session cookie, so this client never sends `owner` or
 * `userId`. Loads are `GET /api/trips`, edits are the same idempotent
 * `POST /api/trips` the Planner uses (keyed on `clientDraftId`, mode "save"),
 * and deletes are `DELETE /api/trips` with `{ tripId }`. A 401 calls
 * `handleUnauthorized()`. The account keeps the newest 20 trips; the device-only
 * guest store keeps the newest 5.
 *
 * Session source (signed-in vs anonymous): the SERVER session, read with
 * `fetchSession()` and kept current with `subscribeSession()` (account-sync
 * Req 4.1, 4.7). The browser-local `tripgenie.session` value is a display cache
 * only and is not used to decide signed-in state. After sign-in is detected the
 * page runs `runMigrationV2()` and `runGuestMerge()` once each per page load.
 *
 * Behaviour:
 *   • Anonymous → a sign-in prompt reusing the Req 1 Identity_Provider entry and
 *     NO other traveler's trips (Req 27.1).
 *   • Signed-in → the traveler's account trips (Req 27.2), with a loading
 *     skeleton, an error state with retry that keeps local data visible, and an
 *     empty state with a plan-a-trip link (account-sync Req 4.2–4.4, 27.3).
 *   • View a saved trip (Req 27.4); edit it (Req 27.5) and delete it (Req 27.6)
 *     — owner-scoped against the Trip_Store.
 *   • Resume an unfinished trip → navigate to `/plan` with the trip's
 *     `Trip_Context` restored via a `?trip=` query parameter (Req 27.7).
 *   • Confirmed bookings are shown SEPARATELY from self-created itineraries,
 *     with a visible distinction, keyed on the stored `status` (Req 27.8).
 *   • The Site_Footer is rendered by the layout (Req 27.9) — not added here.
 *
 * Surfaces use the minimalist Design_System tokens (ui-redesign Req 13): clean
 * white `card` surfaces for each trip / booking card, a light `card` for the
 * sign-in / empty invitations, and `motion-rise` for the one-time entrance
 * motion. The itinerary-vs-booking distinction is carried as a light accent
 * (a left border + badge), not a heavy treatment. Layout stays single-column
 * and overflow-free at ≥320px.
 *
 * Requirements: 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 27.7, 27.8, 27.9.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import AuthLanding from "@/components/auth-landing";
import { useDestinationImage } from "@/components/destination-image";
import { formatInr, summarizeTrip, type TripCardSummary } from "@/lib/trip-card-summary";
import { usePageAssistantContext } from "@/components/use-page-assistant-context";
import { illustration } from "@/lib/illustrations";
import type { IdentityProviderPolicy, IdentitySession } from "@/lib/identity";
import type { StoredTrip } from "@/lib/trip-retention";
import { readLocalHistory } from "@/lib/history/local-store";
import {
  fetchSession,
  handleUnauthorized,
  runMigrationV2,
  subscribeSession,
  type SessionState,
} from "@/lib/client/account-session";
import { runGuestMerge } from "@/lib/client/run-guest-merge";
import {
  setSyncFailed,
  setSyncSaved,
  setSyncSaving,
  setSyncUnavailable,
} from "@/lib/client/use-sync-status";

/** Migration and guest merge each run at most once per page load, after sign-in. */
let postSignInStarted = false;

/** A single restrained header accent reused across the page states (Req 13.1). */
const HEADER_ILLUSTRATION = illustration("suitcase");

/** Map the server session to the page's identity (display fields only). */
function identityFromState(state: SessionState): IdentitySession | null {
  if (!state.signedIn || !state.user) return null;
  return {
    userId: state.user.email,
    firstName: state.user.name?.trim().split(/\s+/)[0] || undefined,
    email: state.user.email,
  };
}

/** A trip whose stored status marks it a confirmed booking (Req 27.8). */
function isConfirmedBooking(trip: StoredTrip): boolean {
  return trip.status.trim().toLowerCase() === "confirmed";
}

/** A trip that is still in progress and can be resumed in the Planner (Req 27.7). */
function isResumable(trip: StoredTrip): boolean {
  const s = trip.status.trim().toLowerCase();
  return s === "draft" || s === "in-progress" || s === "planning";
}

/**
 * Booking details "when available" (Req 7.8). The Trip_Store strips sensitive
 * keys before persisting (`stripSensitive`, Req 13.6), so whatever confirmation
 * fields survive into `payload` are safe to surface. We read ONLY the known
 * non-sensitive confirmation fields that are actually present in the stored
 * payload — we never fabricate booking data. When none exist we return null and
 * the card shows nothing extra.
 */
function bookingDetails(trip: StoredTrip): string | null {
  const payload = trip.payload ?? {};
  // A confirmation may be stored either flat on the payload or under a nested
  // `booking` object; read both, flat keys taking precedence.
  const nested =
    payload.booking !== null &&
    typeof payload.booking === "object" &&
    !Array.isArray(payload.booking)
      ? (payload.booking as Record<string, unknown>)
      : {};
  const source: Record<string, unknown> = { ...nested, ...payload };

  const pick = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
    return null;
  };

  const parts: string[] = [];
  const reference = pick("confirmationNumber", "confirmation", "bookingReference", "reference", "orderId");
  if (reference) parts.push(`Confirmation ${reference}`);
  const provider = pick("provider", "supplier", "airline", "hotel");
  if (provider) parts.push(provider);
  const total = pick("total", "totalPrice", "amount");
  if (total) parts.push(/^[^0-9]/.test(total) ? total : `Total ${total}`);

  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Minimal, non-PII trip view for the site assistant (title, destination, dates, status). */
function assistantTripSummary(trip: StoredTrip) {
  const payload = (trip.payload ?? {}) as Record<string, unknown>;
  const ctx =
    payload.context !== null && typeof payload.context === "object"
      ? (payload.context as Record<string, unknown>)
      : {};
  const dates =
    payload.dates !== null && typeof payload.dates === "object"
      ? (payload.dates as Record<string, unknown>)
      : {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : undefined);
  return {
    title: String(trip.name ?? "").slice(0, 120),
    destination: str(ctx.destination),
    startDate: str(dates.departDate) ?? str(dates.checkIn),
    endDate: str(dates.returnDate) ?? str(dates.checkOut),
    status: String(trip.status ?? "").slice(0, 40),
  };
}

type LoadState =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; trips: StoredTrip[] };

export interface MyTripsClientProps {
  /** Enabled-provider policy, reused from Req 1; drives the sign-in prompt (Req 27.1 / 29.5). */
  providerPolicy: IdentityProviderPolicy;
  /**
   * Optional session override, injected by tests so signed-in vs anonymous can
   * be asserted without a server session check. Defaults to the server session
   * via `fetchSession()` / `subscribeSession()`.
   */
  session?: IdentitySession | null;
}

export default function MyTripsClient({ providerPolicy, session }: MyTripsClientProps) {
  // Resolve the session from the server on mount, unless a test injected one.
  // `undefined` means "not resolved yet" (server render / first paint); `null`
  // means "resolved and anonymous".
  const [resolved, setResolved] = useState<IdentitySession | null | undefined>(
    session,
  );
  useEffect(() => {
    if (session !== undefined) {
      setResolved(session);
      return;
    }
    let cancelled = false;
    const unsubscribe = subscribeSession((state) => {
      if (cancelled || state.error) return;
      setResolved(identityFromState(state));
      if (!state.signedIn) postSignInStarted = false;
    });
    void fetchSession().then((state) => {
      // A network error leaves the page usable as a guest (local data only).
      if (!cancelled && state.error) setResolved(null);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [session]);

  const signedIn = Boolean(resolved);
  const [load, setLoad] = useState<LoadState>({ phase: "loading" });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const loadTrips = useCallback(async () => {
    setLoad({ phase: "loading" });
    try {
      // The server scopes to the session owner, so no other traveler's trips can
      // appear (Req 27.1/27.2). The account keeps the newest 20 trips.
      const res = await fetch("/api/trips", {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        cache: "no-store",
      });
      if (res.status === 401) {
        handleUnauthorized();
        throw new Error("Signed out.");
      }
      if (!res.ok) throw new Error(`Request failed (${res.status}).`);
      const body = (await res.json()) as { trips?: StoredTrip[] };
      setLoad({ phase: "ready", trips: Array.isArray(body.trips) ? body.trips : [] });
    } catch {
      setLoad({ phase: "error", message: "We could not load your trips. Please try again." });
    }
  }, []);

  useEffect(() => {
    if (resolved === undefined) return; // still resolving the session
    if (!signedIn) {
      // Anonymous: never fetch another traveler's data (Req 27.1).
      setLoad({ phase: "ready", trips: [] });
      return;
    }
    void loadTrips();
  }, [resolved, signedIn, loadTrips]);

  // After sign-in is detected: one-time migration, then the guest merge, each
  // once per page load. Reload the account trips if the merge uploaded any.
  useEffect(() => {
    if (!signedIn || postSignInStarted) return;
    postSignInStarted = true;
    runMigrationV2();
    void runGuestMerge().then((summary) => {
      if (summary.uploaded > 0) void loadTrips();
    });
  }, [signedIn, loadTrips]);

  // On a load error the page keeps this device's local trips visible (Req 4.3).
  const localTrips = useMemo(
    () => (load.phase === "error" ? readLocalHistory() : []),
    [load.phase],
  );
  const trips = load.phase === "ready" ? load.trips : localTrips;
  const { bookings, itineraries } = useMemo(() => {
    const bookings: StoredTrip[] = [];
    const itineraries: StoredTrip[] = [];
    for (const trip of trips) {
      (isConfirmedBooking(trip) ? bookings : itineraries).push(trip);
    }
    return { bookings, itineraries };
  }, [trips]);

  // Site-wide assistant context: up to 20 saved trips, no PII beyond
  // title, destination, dates and status.
  const assistantTrips = useMemo(
    () => trips.slice(0, 20).map(assistantTripSummary),
    [trips],
  );
  usePageAssistantContext({
    page: "trips",
    slot: "list",
    summary: signedIn
      ? `My Trips: ${assistantTrips.length} saved trip${assistantTrips.length === 1 ? "" : "s"}.`
      : "My Trips: signed out, no trips shown.",
    data: { trips: assistantTrips },
  });

  // ── Owner-scoped Trip_Store actions (Req 27.4–27.7) ──────────────────────

  /** View: toggle an inline, fully-legible detail panel (Req 27.4). */
  const view = useCallback((tripId: string) => {
    setOpenId((current) => (current === tripId ? null : tripId));
  }, []);

  /**
   * Edit: rename the trip via the same idempotent save the Planner uses. The
   * save is keyed on the trip's own `clientDraftId`, so it updates in place for
   * this owner rather than creating a duplicate (Property 31). Scoped to the
   * resolved owner only (Req 27.5).
   */
  const edit = useCallback(
    async (trip: StoredTrip) => {
      if (!signedIn) return;
      const next = typeof window !== "undefined"
        ? window.prompt("Rename this trip", trip.name)
        : null;
      const name = next?.trim();
      if (!name || name === trip.name) return;
      setBusyId(trip.tripId);
      setSyncSaving();
      try {
        const res = await fetch("/api/trips", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({
            clientDraftId: trip.clientDraftId,
            name,
            status: trip.status,
            payload: trip.payload,
            mode: "save",
          }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          setSyncFailed();
          throw new Error("Signed out.");
        }
        if (res.status === 503) {
          setSyncUnavailable();
          throw new Error("Storage unavailable.");
        }
        if (!res.ok) throw new Error(`Save failed (${res.status}).`);
        const body = (await res.json().catch(() => null)) as { persisted?: boolean } | null;
        if (body?.persisted !== true) {
          setSyncFailed(() => void edit(trip));
          throw new Error("Not persisted.");
        }
        setSyncSaved();
        await loadTrips();
      } catch {
        setLoad({ phase: "error", message: "We could not update that trip. Please try again." });
      } finally {
        setBusyId(null);
      }
    },
    [signedIn, loadTrips],
  );

  /**
   * Delete: remove the signed-in traveler's own trip via the trips API. We send
   * only the tripId; the server scopes the delete to the session owner
   * (Req 27.6). After a successful delete we reload the account trips.
   */
  const remove = useCallback(
    async (trip: StoredTrip) => {
      if (!signedIn) return;
      if (typeof window !== "undefined" && !window.confirm(`Delete "${trip.name}"?`)) {
        return;
      }
      setBusyId(trip.tripId);
      setSyncSaving();
      try {
        const res = await fetch("/api/trips", {
          method: "DELETE",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({ tripId: trip.tripId }),
        });
        if (res.status === 401) {
          handleUnauthorized();
          setSyncFailed();
          throw new Error("Signed out.");
        }
        if (res.status === 503) {
          setSyncUnavailable();
          throw new Error("Storage unavailable.");
        }
        if (!res.ok) {
          setSyncFailed(() => void remove(trip));
          throw new Error(`Delete failed (${res.status}).`);
        }
        setSyncSaved();
        await loadTrips();
      } catch {
        setLoad({ phase: "error", message: "We could not delete that trip. Please try again." });
      } finally {
        setBusyId(null);
      }
    },
    [signedIn, loadTrips],
  );

  // Resume target: /plan with the trip's Trip_Context restored (Req 27.7). We
  // pass the trip id so the Planner can rehydrate the owner-scoped context.
  const resumeHref = (trip: StoredTrip) =>
    `/plan?trip=${encodeURIComponent(trip.tripId)}`;

  // ── Render ───────────────────────────────────────────────────────────────

  // Still resolving the session on first client paint — show a neutral
  // placeholder rather than briefly flashing the anonymous prompt.
  if (resolved === undefined) {
    return (
      <main className="shell my-trips">
        <p className="eyebrow">Your trips</p>
        <h1 className="display">My Trips</h1>
        <p className="lead" aria-live="polite">Loading your trips…</p>
      </main>
    );
  }

  // Anonymous: present the sign-in prompt (Req 1 entry) and no other traveler's
  // trips (Req 27.1). `AuthLanding` is the same Identity_Provider entry used on
  // the account landing page.
  if (!signedIn) {
    return (
      <AuthLanding
        policy={providerPolicy}
        session={null}
        afterSignInPath="/trips"
        heading="My Trips"
        subheading="Sign in to see your saved trips and confirmed bookings. We keep each traveler's trips private to their account."
      />
    );
  }

  const firstName = resolved?.firstName?.trim();

  return (
    <main className="shell my-trips">
      <header className="my-trips__header">
        <div>
          <p className="eyebrow">Your trips</p>
          <h1 className="display">
            {firstName ? `${firstName}'s trips` : "My Trips"}
          </h1>
        </div>
        {/* Restrained single header accent from the Illustration_Library (Req 13.1). */}
        <Image
          className="my-trips__header-art"
          src={HEADER_ILLUSTRATION.src}
          width={HEADER_ILLUSTRATION.width}
          height={HEADER_ILLUSTRATION.height}
          alt=""
          aria-hidden="true"
          priority={false}
        />
      </header>

      {load.phase === "loading" && (
        <div className="skeleton" role="status" aria-live="polite" aria-busy="true">
          <span className="sr-only">Loading your trips…</span>
          <div className="skeleton__block skeleton__block--title" />
          <div className="skeleton__grid">
            <div className="skeleton__card" />
            <div className="skeleton__card" />
          </div>
        </div>
      )}

      {load.phase === "error" && (
        <section className="card my-trips__error" role="alert">
          <p>{load.message}</p>
          <button
            type="button"
            className="cta"
            onClick={() => void loadTrips()}
          >
            Try again
          </button>
        </section>
      )}

      {load.phase === "ready" && trips.length === 0 && (
        // Signed-in with no trips: invite a search or the Planner (Req 27.3).
        <section className="card motion-rise my-trips__empty" aria-labelledby="empty-heading">
          <h2 id="empty-heading" className="my-trips__empty-title">No trips yet</h2>
          <p>Start exploring stays or let the AI Travel Assistant plan something for you.</p>
          <div className="my-trips__empty-actions">
            {/* Primary_Action (orange) — plan a trip (account-sync Req 4.4). */}
            <Link href="/plan" className="cta">Plan a trip</Link>
            {/* Secondary neutral action — discovery route (Req 13.4). */}
            <Link href="/stays" className="btn">Start a search</Link>
          </div>
        </section>
      )}

      {load.phase !== "loading" && trips.length > 0 && (
        <>
          {/* Self-created itineraries — distinct from confirmed bookings (Req 27.8). */}
          <section className="my-trips__group" aria-labelledby="itineraries-heading">
            <h2 id="itineraries-heading" className="my-trips__group-title">
              Trips you&rsquo;re planning
            </h2>
            {itineraries.length === 0 ? (
              <p className="my-trips__group-empty">
                No in-progress trips. Confirmed bookings appear below.
              </p>
            ) : (
              <ul className="my-trips__list">
                {itineraries.map((trip) => (
                  <li key={trip.tripId}>
                    <TripCard
                      trip={trip}
                      kind="itinerary"
                      open={openId === trip.tripId}
                      busy={busyId === trip.tripId}
                      onView={() => view(trip.tripId)}
                      onEdit={() => void edit(trip)}
                      onDelete={() => void remove(trip)}
                      resumeHref={isResumable(trip) ? resumeHref(trip) : null}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Confirmed bookings — presented separately, visibly distinct (Req 27.8). */}
          <section className="my-trips__group my-trips__group--bookings" aria-labelledby="bookings-heading">
            <h2 id="bookings-heading" className="my-trips__group-title">
              Confirmed bookings
            </h2>
            {bookings.length === 0 ? (
              <p className="my-trips__group-empty">No confirmed bookings yet.</p>
            ) : (
              <ul className="my-trips__list">
                {bookings.map((trip) => (
                  <li key={trip.tripId}>
                    <TripCard
                      trip={trip}
                      kind="booking"
                      open={openId === trip.tripId}
                      busy={busyId === trip.tripId}
                      onView={() => view(trip.tripId)}
                      onEdit={() => void edit(trip)}
                      onDelete={() => void remove(trip)}
                      resumeHref={null}
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}

/** A single trip / booking card — a clean white surface, fully legible. */
export function TripCard({
  trip,
  kind,
  open,
  busy,
  onView,
  onEdit,
  onDelete,
  resumeHref,
}: {
  trip: StoredTrip;
  kind: "itinerary" | "booking";
  open: boolean;
  busy: boolean;
  onView: () => void;
  onEdit: () => void;
  onDelete: () => void;
  resumeHref: string | null;
}) {
  const detailId = `trip-detail-${trip.tripId}`;
  const updated = formatDate(trip.updatedAt);
  // Booking details "when available" (Req 7.8): a concise line, only shown when
  // the stored payload actually carries confirmation data (never fabricated).
  const booking = bookingDetails(trip);

  // Each card surfaces exactly one orange Primary_Action (Req 13.2): "Resume in
  // Planner" when the itinerary is resumable, otherwise the "View" control.
  const viewIsPrimary = !resumeHref;
  const summary = useMemo(() => summarizeTrip(trip), [trip]);
  const chips = tripChips(summary);

  return (
    <article
      className={`card motion-rise my-trips__card my-trips__card--${kind}`}
    >
      <TripPhoto summary={summary} fallbackTitle={trip.name} />
      <div className="my-trips__card-head">
        <div>
          {chips.length > 0 && (
            <ul className="my-trips__chips" aria-label="Trip facts">
              {chips.map((c) => (
                <li key={c} className="my-trips__chip">{c}</li>
              ))}
            </ul>
          )}
          <p className="my-trips__card-meta">
            <span className={`my-trips__badge my-trips__badge--${kind}`}>
              {kind === "booking" ? "Confirmed booking" : "Itinerary"}
            </span>
            {updated && <span className="my-trips__updated">Updated {updated}</span>}
          </p>
          {booking && (
            // Concise booking-details line, rendered through existing classes
            // (Req 7.8). Shown only when the payload carries confirmation data.
            <p className="my-trips__card-meta">
              <span className="my-trips__updated">{booking}</span>
            </p>
          )}
        </div>
      </div>

      <div className="my-trips__actions">
        <button
          type="button"
          className={
            viewIsPrimary
              ? "my-trips__action my-trips__action--primary"
              : "my-trips__action"
          }
          onClick={onView}
          aria-expanded={open}
          aria-controls={detailId}
          disabled={busy}
        >
          {open ? "Hide details" : "View"}
        </button>
        {resumeHref && (
          <Link href={resumeHref} className="my-trips__action my-trips__action--resume">
            Resume in Planner
          </Link>
        )}
        <button
          type="button"
          className="my-trips__action"
          onClick={onEdit}
          disabled={busy}
        >
          Edit
        </button>
        <button
          type="button"
          className="my-trips__action my-trips__action--danger"
          onClick={onDelete}
          disabled={busy}
        >
          {busy ? "Working…" : "Delete"}
        </button>
      </div>

      {open && (
        <div id={detailId} className="my-trips__detail">
          <TripItinerary summary={summary} resumeHref={resumeHref} />
          <p className="my-trips__meta-row">
            <span>Status: {trip.status}</span>
            <span>Created: {formatDate(trip.createdAt) ?? "—"}</span>
            <span>Last updated: {updated ?? "—"}</span>
          </p>
        </div>
      )}
    </article>
  );
}

/** Short fact chips under the title: dates, nights, travellers, budget, diet. */
function tripChips(s: TripCardSummary): string[] {
  const chips: string[] = [];
  if (s.dateRange) chips.push(s.dateRange);
  if (s.nights !== undefined) chips.push(`${s.nights} ${s.nights === 1 ? "night" : "nights"}`);
  else if (s.dayCount !== undefined) chips.push(`${s.dayCount} ${s.dayCount === 1 ? "day" : "days"}`);
  if (s.travellers) chips.push(s.travellers);
  if (s.budget) chips.push(s.budget);
  if (s.diet) chips.push(s.diet);
  if (s.pace) chips.push(`${s.pace} pace`);
  return chips;
}

/**
 * Destination photo at the top of a card. The single /api/image request (through
 * the shared `useDestinationImage` hook) starts only once the card scrolls near
 * the viewport. Until then, and if no photo resolves, a gradient frame is shown.
 */
function TripPhoto({ summary, fallbackTitle }: { summary: TripCardSummary; fallbackTitle: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const query = summary.destination ?? "";
  const heading = summary.title ?? (fallbackTitle.trim() ? "Saved trip" : "Untitled trip");
  return (
    <div ref={ref} className="my-trips__photo">
      {near && query ? <TripPhotoImage query={query} /> : <div className="my-trips__photo-fallback" aria-hidden="true" />}
      <div className="my-trips__photo-scrim" aria-hidden="true" />
      <div className="my-trips__photo-text">
        {summary.destination && (
          <p className="my-trips__photo-route">
            {summary.origin ? `${summary.origin} → ${summary.destination}` : summary.destination}
          </p>
        )}
        <h3 className="my-trips__card-title my-trips__photo-title">{heading}</h3>
      </div>
    </div>
  );
}

function TripPhotoImage({ query }: { query: string }) {
  const { url, srcSet, alt, onError } = useDestinationImage(query, 0, "card");
  return url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img className="my-trips__photo-img" src={url} srcSet={srcSet} alt={alt || query} loading="lazy" onError={onError} />
  ) : (
    <div className="my-trips__photo-fallback my-trips__photo-fallback--loading" aria-hidden="true" />
  );
}

/** Readable day-by-day itinerary, or an empty state when nothing was saved. */
function TripItinerary({ summary, resumeHref }: { summary: TripCardSummary; resumeHref: string | null }) {
  if (summary.days.length === 0) {
    return (
      <div className="my-trips__no-itinerary">
        <p className="my-trips__no-itinerary-title">No itinerary saved yet</p>
        <p className="my-trips__payload-empty">
          This trip was saved before a plan was generated. Open it in the Planner to build the day-by-day plan.
        </p>
        {resumeHref && (
          <Link href={resumeHref} className="my-trips__action my-trips__action--resume">
            Resume in Planner
          </Link>
        )}
      </div>
    );
  }
  return (
    <div className="my-trips__itinerary">
      {summary.totalInr !== undefined && (
        <p className="my-trips__total">Estimated total: <strong>{formatInr(summary.totalInr)}</strong></p>
      )}
      <ol className="my-trips__days">
        {summary.days.map((d) => (
          <li key={d.day} className="my-trips__day">
            <h4 className="my-trips__day-title">
              Day {d.day}
              {d.date ? ` · ${d.date}` : ""}
              {d.title ? ` · ${d.title}` : ""}
            </h4>
            {d.stops.length > 0 && (
              <ul className="my-trips__stops">
                {d.stops.map((s, i) => (
                  <li key={`${d.day}-${i}`} className="my-trips__stop">
                    {s.time && <span className="my-trips__stop-time">{s.time}</span>}
                    <span>{s.name}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Format an ISO timestamp for display; returns null for an unparseable value. */
function formatDate(iso: string): string | null {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
