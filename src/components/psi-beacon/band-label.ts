export function sentenceCaseBand(band: string): string {
  return band.charAt(0).toUpperCase() + band.slice(1).toLowerCase();
}
