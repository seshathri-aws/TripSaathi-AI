/**
 * Well-known paid attractions (observation decks, towers, museums, aquariums, theme parks).
 * Pure and total. A stop that matches is never shown as free: only a verified price or an
 * "unconfirmed" label may appear for it (obscura-browser-extraction task 15).
 */

const FREE_TYPES = new Set(["park", "beach", "natural_feature", "hiking_area", "national_park", "city_park"]);

const PAID_TYPES = new Set(["museum", "aquarium", "amusement_park", "water_park", "zoo", "observation_deck"]);

const PAID_NAME =
  /\b(?:observation\s+(?:deck|tower|wheel)|observatory|at\s+the\s+top|sky\s?(?:deck|view|walk|garden|tower)|deck|tower|burj|museum|aquarium|theme\s+park|water\s?park|amusement\s+park|zoo|cable\s+car|ferris\s+wheel|planetarium)\b/i;

export function isLikelyPaidAttraction(name: unknown, primaryType?: string | null): boolean {
  try {
    const type = typeof primaryType === "string" ? primaryType.toLowerCase() : "";
    if (FREE_TYPES.has(type)) return false;
    if (PAID_TYPES.has(type)) return true;
    return typeof name === "string" && PAID_NAME.test(name);
  } catch {
    return false;
  }
}
