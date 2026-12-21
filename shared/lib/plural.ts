/** Format a count with its singular or plural noun (e.g. `1 route`, `2 routes`). */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
