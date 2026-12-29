/**
 * Calendar-day formatters. `utc: true` pins the calendar day to UTC, which is
 * required whenever the source is a day-precision value (an ISO `YYYY-MM-DD`
 * string or a UTC-midnight timestamp) — formatting those in local time shifts
 * the rendered day by one west of Greenwich.
 */
export function formatShortDate(date: Date, options: { utc?: boolean } = {}): string {
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    ...(options.utc ? { timeZone: "UTC" } : {}),
  });
}

/** Named idiom for the off-by-one-proof day label ("Aug 9, 2026", always UTC). */
export function formatUtcDayLabel(date: Date): string {
  return formatShortDate(date, { utc: true });
}
