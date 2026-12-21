function escapeMarkup(value: string, apostrophe: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", apostrophe);
}

export function escapeXml(value: string): string {
  return escapeMarkup(value, "&apos;");
}

export function escapeHtml(value: string): string {
  return escapeMarkup(value, "&#39;");
}
