import { escapeHtml } from "@shared/lib/markup-escape";

export { escapeHtml };

export function formatCoinSymbol(stablecoinId: string, symbol: string, linkSymbol = false): string {
  const bold = `<b>${escapeHtml(symbol)}</b>`;
  return linkSymbol
    ? `<a href="https://pharos.watch/stablecoin/${encodeURIComponent(stablecoinId)}">${bold}</a>`
    : bold;
}

export function formatCompactSymbol(stablecoinId: string, symbol: string, linkSymbol = false): string {
  return linkSymbol ? formatCoinSymbol(stablecoinId, symbol, true) : escapeHtml(symbol);
}
