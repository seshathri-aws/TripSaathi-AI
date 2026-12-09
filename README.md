# Tripsaathi AI

An AI-concierge-first travel-planning app. Describe the trip you have in mind and Tripsaathi AI captures it into a live trip profile and builds a day-by-day plan.

Built with Next.js (App Router), React, and TypeScript, on a minimalist, illustration-led design system: white canvas, emerald/mint greens, and a single warm orange for primary actions.

## Features

- AI Travel Assistant: a two-pane conversational planner with a live "Your new trip" profile (route, dates, flights and class, who is joining, food and dietary, trip vibe, special needs), served at both / and /plan.
- Discover, Flights, Stays, and My Trips routes with a shared slim nav and light footer.
- Centralized design tokens mirrored 1:1 into CSS custom properties, enforced by a token-consistency test.
- Local SVG illustration library under public/illustrations.
- Provenance-honest: estimated/demo data is always labelled; no invented live availability or confirmed bookings.
- Responsive and accessible: single-column on mobile, 44px touch targets, reduced-motion-safe transitions.

## Getting started

Install dependencies and start the local server from this folder:

```bash
npm install
npm run dev
```

Then open http://localhost:3000.

## Scripts

- `dev` - start the dev server (http://localhost:3000)
- `build` - production build
- `start` - serve the production build
- `typecheck` - type-check with tsc --noEmit
- `test` - run the Vitest suite
- `lint` - lint with next lint

## Project structure

```
app/          App Router routes (/, /plan, /flights, /stays, /trips, /account, ...) and globals.css
components/    UI components (concierge-home, global-nav, site-footer, offer cards, ...)
lib/          Framework-free core: design-system, route/date intake, pricing, itinerary, illustrations
public/       Static assets including the SVG illustration library
test/         Vitest suites (design-system, token consistency, responsive, nav, provenance)
```

## Itinerary grounding (SearXNG)

Itinerary generation can optionally be grounded with web search results from a self-hosted SearXNG instance. It is off by default. Set these variables (placeholders shown; never commit real values):

```
SEARXNG_BASE_URL=https://searxng.example.invalid
SEARXNG_SECRET_HEADER_NAME=<header-name>
SEARXNG_SECRET_HEADER_VALUE=<header-secret>
TRIPGENIE_SEARXNG_ENABLED=true
```

- `SEARXNG_BASE_URL` - must be https with no credentials (no user:password@). Redirects are refused, so use the canonical URL.
- `SEARXNG_SECRET_HEADER_NAME` / `SEARXNG_SECRET_HEADER_VALUE` - header sent with every request; both must be set or no header is sent.
- `TRIPGENIE_SEARXNG_ENABLED` - off unless the value is `true` or `1`. When off, or when search fails, itineraries are generated exactly as before.

These are server-only (no `NEXT_PUBLIC_` prefix). On Amplify, variables are inlined at build time, so changing the flag (or any value) needs a redeploy. On a self-hosted runtime a restart is enough.

See [docs/searxng/README.md](docs/searxng/README.md) for the deployment reference.

## Web-grounded pricing

Activity prices in the itinerary can optionally be backed by web evidence from the same self-hosted SearXNG instance. It is off by default. Placeholder values only; never commit real values:

```
SEARXNG_BASE_URL=https://search.example.com
TRIPGENIE_WEB_PRICING_ENABLED=true
```

- `TRIPGENIE_WEB_PRICING_ENABLED` - off unless the value is `true` or `1`. When off, or when search fails, prices come from the AI estimate or the category estimate exactly as before.
- Needs `SEARXNG_BASE_URL` (and the header settings above) to be configured. It is independent of `TRIPGENIE_SEARXNG_ENABLED`, so either feature can be on without the other.
- Runs only in `/api/activity-prices`, with at most 10 queries inside an 8 s budget.
- Entry fees are cached for 7 days and other prices for 24 h.
- Prices found this way are labelled "Web price" with the source host and the time checked. They are estimates, never shown as confirmed or bookable. A bus or train fare line, when shown, is informational and never added to totals.
- Server-only (no `NEXT_PUBLIC_` prefix). On Amplify, variables are inlined at build time, so changing the flag needs a redeploy.

## Browser extraction (Obscura)

When SearXNG finds pages for an attraction but no ticket price, or Google Places has no opening hours, the itinerary can open those pages in [Obscura](https://github.com/h4ckf0r0day/obscura), a self-hosted headless browser, and read the price, hours and parking details. It is off by default. Placeholder values only; never commit real values:

```
TRIPGENIE_OBSCURA_ENABLED=true
OBSCURA_BASE_URL=https://search.example.com/obscura
OBSCURA_AUTH_TOKEN=<at-least-32-characters>
OBSCURA_SECRET_HEADER_NAME=<header-name>
OBSCURA_SECRET_HEADER_VALUE=<header-secret>
OBSCURA_USER_AGENT_CONTACT=https://github.com/<owner>/<repo>
```

- `TRIPGENIE_OBSCURA_ENABLED` - off unless the value is `true` or `1`. When off, or when any setting is missing or invalid, itineraries are built exactly as before.
- Needs web-grounded pricing (`TRIPGENIE_WEB_PRICING_ENABLED` and `SEARXNG_BASE_URL`), because Obscura only opens pages that SearXNG found. It never opens a URL typed by a user.
- `OBSCURA_USER_AGENT_CONTACT` - a public https page that site owners can use to reach you. The feature stays off while it is the `example.com` placeholder.
- Runs only for sightseeing stops, never for meals. At most 2 pages per stop and 6 pages per itinerary batch, within the existing batch time budget.
- Respects site rules: robots.txt is obeyed, major flight and hotel aggregators are never opened, and a site that answers 401, 403, 429 or a bot check is left alone for up to 6 hours. Obscura runs without stealth mode, and each site gets at most one request every 5 seconds.
- Prices pass the same checks as other web prices and are labelled with the source host and the time checked. Prices in other currencies (for example "AED 169") are converted to INR. Hours appear as "Typical hours" only when Google has none, and parking appears as "Parking" when found.
- Results are cached for 24 h. Any Obscura failure or timeout falls back silently to the SearXNG result, then the existing estimates.
- Flight and hotel prices still come only from SerpApi.
- Server-only (no `NEXT_PUBLIC_` prefix). On Amplify, variables are inlined at build time, so changing the flag needs a redeploy.

Obscura runs next to SearXNG on the same host, behind Caddy and a small authenticated sidecar. See [docs/obscura/README.md](docs/obscura/README.md) for the architecture, every setting, Docker Compose and EC2 deployment, the smoke test (`node scripts/obscura-smoke.mjs`) and troubleshooting.

## Notes

This is a demo/prototype. Travel data (flights, stays, prices) is estimated and clearly labelled - no real bookings are made and no payment is taken.

Prices and opening hours read from websites by SearXNG or Obscura are estimates taken from public pages at the time shown. They are never confirmed or bookable, and many official sites block automated access, so some attractions show an estimate or "Price not confirmed" instead.
