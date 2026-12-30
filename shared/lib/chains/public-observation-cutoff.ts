/** The announced CoinGecko/Ankr cutoff for public Scroll observations (2027-01-06 07:00 UTC). */
export const SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC = Date.UTC(2027, 0, 6, 7) / 1000;

/** A response after the public-data cutoff cannot treat Scroll observations as current. */
export function isScrollPublicObservationUnavailable(nowSec: number): boolean {
  return nowSec >= SCROLL_PUBLIC_OBSERVATION_CUTOFF_SEC;
}
